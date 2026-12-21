// v2.4.3 Wave 1 — Options › General › Storage & Cleanup (DAT-09 / DAT-10 / SET-06).
// Rendered INSIDE the existing Settings modal DOM (GPU-00: zero new windows, popups or native dialogs; confirmations
// are in-flow rows, never window.confirm()). The server owns every path: the panel only ever sends the server-issued
// planId, category names and an action — never a file or folder to delete.
// Reuses the Style 2 card grammar (set-sec / opt-card / field / bi-* / vm-badge) — no new CSS.
import { api as defaultApi, esc as defaultEsc, toast as defaultToast } from "./api.js";

export const STORAGE_CATEGORY_LABELS = Object.freeze({
  backups: "Old backups (keeps 14 days + 3 verified copies per pool)",
  attachments: "Unused attachments older than 7 days (moved to a 30-day quarantine first)",
  temp: "Stale temp files, old update downloads and idle model downloads",
});

export function fmtStorageBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const u = ["KB", "MB", "GB", "TB"]; let x = v / 1024; let i = 0;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x >= 100 ? Math.round(x) : x.toFixed(1)} ${u[i]}`;
}

/** Badge for the voice models folder state: default / ok / missing / unwritable. */
export function modelsDirBadgeHtml(md, esc = defaultEsc) {
  if (!md) return "";
  if (md.state === "missing") return `<span class="vm-badge err" data-models-dir-badge="missing">Drive / folder missing</span>`;
  if (md.state === "unwritable") return `<span class="vm-badge err" data-models-dir-badge="unwritable">Not writable</span>`;
  if (md.state === "ok") return `<span class="vm-badge ok" data-models-dir-badge="ok">Custom folder</span>`;
  return `<span class="vm-badge" data-models-dir-badge="default">${esc("Default folder")}</span>`;
}

/** Pure: the storage breakdown card (reclaimable vs quarantined vs protected vs freed, clearly labeled). */
export function storageSummaryHtml(sum, esc = defaultEsc) {
  if (!sum) return `<p class="desc muted" data-st-loading>Measuring storage…</p>`;
  if (sum.error) return `<p class="desc" data-st-error>Storage summary is unavailable (${esc(sum.error)}).</p>`;
  const c = sum.categories || {};
  const b = fmtStorageBytes;
  const row = (label, bytes, note = "") => `<tr><td>${label}</td><td style="text-align:right">${b(bytes)}</td><td class="muted">${note}</td></tr>`;
  const att = c.attachments || {};
  const bk = c.backups || {};
  const q = c.quarantine || {};
  const notice = sum.notice?.text ? `<div class="bi-summary" data-st-notice>${esc(sum.notice.text)} <button type="button" class="btn-sm" data-st-dismiss>Dismiss</button></div>` : "";
  const blocked = att.gcBlocked ? `<p class="desc" data-st-gc-blocked style="margin:6px 0 0">Attachment cleanup is paused: ${esc(att.gcBlocked)}</p>` : "";
  return `${notice}
    <div class="bi-opts" style="gap:18px;margin-bottom:8px" data-st-totals>
      <span><b data-st-reclaimable>${b(sum.reclaimableBytes)}</b> reclaimable</span>
      <span><b data-st-quarantined>${b(sum.quarantinedBytes)}</b> in quarantine</span>
      <span><b data-st-protected>${b(sum.protectedBytes)}</b> protected</span>
      <span><b data-st-freed>${b(sum.freedBytes)}</b> freed so far</span>
    </div>
    <table class="st-table" style="width:100%;font-size:12px;border-collapse:collapse" data-st-breakdown>
      ${row("Chats database (live)", c.liveDb?.bytes, "protected")}
      ${row("Browser profile (signed-in Browser)", c.browserProfileNative?.bytes, "protected")}
      ${row(`Attachments (${Number(att.count) || 0} files)`, att.bytes, `${Number(att.reclaimableCount) || 0} unused · ${b(att.reclaimableBytes)} reclaimable`)}
      ${row(`Backups (${Number(bk.count) || 0} copies)`, bk.bytes, `${Number(bk.prunableCount) || 0} old · ${b(bk.prunableBytes)} reclaimable · ${Number(bk.protectedCount) || 0} protected`)}
      ${row("Temp files & old downloads", c.temp?.bytes, `${Number(c.temp?.count) || 0} items`)}
      ${row(`Quarantine (${Number(q.count) || 0} items, kept ${Number(q.ttlDays) || 30} days)`, q.bytes, "restorable")}
      ${c.voiceModels ? row("Offline voice models", c.voiceModels.bytes, esc(c.voiceModels.dir || "")) : ""}
      ${c.legacyBrowserProfile?.exists ? row("Legacy browser-profile/ (unused)", c.legacyBrowserProfile.bytes, "manual only") : ""}
    </table>${blocked}`;
}

/** Pure: the "Clean selected" result line. */
export function cleanResultHtml(r, esc = defaultEsc) {
  if (!r) return "";
  const parts = [];
  if (r.freedBytes) parts.push(`freed ${fmtStorageBytes(r.freedBytes)}`);
  if (r.quarantinedBytes) parts.push(`moved ${fmtStorageBytes(r.quarantinedBytes)} to quarantine`);
  if (r.restored) parts.push(`restored ${Number(r.restored)} item${r.restored === 1 ? "" : "s"}`);
  if (!parts.length) parts.push("nothing needed cleaning");
  const errs = Array.isArray(r.errors) && r.errors.length ? ` <span data-st-errors>${r.errors.length} problem${r.errors.length === 1 ? "" : "s"}: ${esc(r.errors.slice(0, 3).map((e) => e.error || e.name).join("; "))}</span>` : "";
  return `<span data-st-result>Done: ${esc(parts.join(", "))}.</span>${errs}`;
}

export function storagePanelHtml() {
  const cats = Object.entries(STORAGE_CATEGORY_LABELS).map(([id, label]) => `<label class="bi-chk"><input type="checkbox" data-st-cat="${id}"> ${label}</label>`).join("");
  return `
    <div class="set-sec" data-storage-root>
      <h3>Storage &amp; Cleanup</h3>
      <p class="desc">Hivemind cleans up after itself: old backups rotate, unused attachments go to a 30-day quarantine first, and your chats database, signed-in Browser profile and newest verified backups are always protected.</p>
      <div class="opt-card opt-card-pad">
        <div data-st-summary>${storageSummaryHtml(null)}</div>
        <div class="bi-opts" style="margin-top:10px;flex-direction:column;align-items:flex-start;gap:6px" data-st-cats>${cats}</div>
        <div class="bi-opts" style="margin-top:10px">
          <button type="button" class="btn-sm" data-st-preview>Preview</button>
          <button type="button" class="btn-primary" data-st-clean>Clean selected</button>
          <button type="button" class="btn-sm" data-st-empty>Empty quarantine now</button>
          <button type="button" class="btn-sm" data-st-restore>Restore quarantine</button>
        </div>
        <div class="bi-summary" data-st-empty-confirm hidden>
          <p class="desc" style="margin:0 0 8px">Permanently delete everything in the quarantine? Attachments that are still used anywhere are put back instead.</p>
          <div class="bi-opts"><button type="button" class="btn-sm danger" data-st-empty-yes>Yes, empty it</button><button type="button" class="btn-sm" data-st-empty-no>Cancel</button></div>
        </div>
        <div class="bi-summary" data-st-msg hidden></div>
      </div>
    </div>
    <div class="set-sec" data-st-auto>
      <h3>Automatic cleanup</h3>
      <div class="opt-card opt-card-pad bi-opts" style="flex-direction:column;align-items:flex-start;gap:6px">
        <label class="bi-chk"><input type="checkbox" data-st-auto-backups> Rotate old backups weekly (turns on after your first Clean)</label>
        <label class="bi-chk"><input type="checkbox" data-st-auto-attachments> Move unused attachments to quarantine weekly (opt-in)</label>
      </div>
    </div>
    <div class="set-sec" data-st-legacy hidden>
      <h3>Legacy browser profile</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 8px">An old <code>browser-profile</code> folder from an earlier version is no longer used (your signed-in Browser lives in <code>browser-profile-native</code>, which is never touched). It is moved to the quarantine first.</p>
        <div class="bi-opts"><button type="button" class="btn-sm" data-st-legacy-btn>Retire legacy browser-profile/</button></div>
        <div class="bi-summary" data-st-legacy-confirm hidden>
          <p class="desc" style="margin:0 0 8px">Move the unused legacy <code>browser-profile</code> folder into the quarantine?</p>
          <div class="bi-opts"><button type="button" class="btn-sm danger" data-st-legacy-yes>Yes, retire it</button><button type="button" class="btn-sm" data-st-legacy-no>Cancel</button></div>
        </div>
      </div>
    </div>
    <div class="set-sec" data-st-models id="storage-voice-models">
      <h3>Offline Voice Models Folder</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 8px" data-st-md-line>Checking…</p>
        <label class="field">Custom folder<input type="text" data-st-md-path placeholder="e.g. <drive>:\\HivemindModels" spellcheck="false"></label>
        <div class="bi-opts" style="margin-top:8px">
          <button type="button" class="btn-sm" data-st-md-browse hidden>Browse…</button>
          <label class="bi-chk"><input type="radio" name="st-md-mode" value="move" data-st-md-move checked> Move existing models</label>
          <label class="bi-chk"><input type="radio" name="st-md-mode" value="switch" data-st-md-switch> Switch only</label>
          <button type="button" class="btn-primary" data-st-md-apply>Use this folder</button>
          <button type="button" class="btn-sm" data-st-md-reset>Reset to default</button>
        </div>
        <div class="bi-summary" data-st-md-msg hidden></div>
      </div>
    </div>`;
}

/** Mount the panel into `host` (inside the Settings modal). */
export function mountStoragePanel(host, { api = defaultApi, toast = defaultToast, esc = defaultEsc, pickFolder = null } = {}) {
  if (!host) return null;
  host.innerHTML = storagePanelHtml();
  const $ = (sel) => host.querySelector(sel);
  let sum = null;
  const show = (el, html) => { if (!el) return; el.innerHTML = html; el.hidden = !html; };
  const renderModelsDir = (md) => {
    const line = $("[data-st-md-line]");
    if (!line || !md) return;
    const warn = md.state === "missing" || md.state === "unwritable" ? ` Downloads are blocked until you reconnect the drive or reset to default.` : "";
    line.innerHTML = `${modelsDirBadgeHtml(md, esc)} <code data-st-md-dir>${esc(md.dir || "")}</code>${warn ? `<span data-st-md-warn>${esc(warn)}</span>` : ""}`;
  };
  async function refresh() {
    show($("[data-st-msg]"), "");
    try { sum = await api("/api/storage/summary"); } catch (e) { sum = { error: e?.message || "request failed" }; }
    if (!host.isConnected) return;
    $("[data-st-summary]").innerHTML = storageSummaryHtml(sum, esc);
    const reclaim = { backups: sum?.categories?.backups?.prunableCount, attachments: sum?.categories?.attachments?.reclaimableCount, temp: sum?.categories?.temp?.count };
    host.querySelectorAll("[data-st-cat]").forEach((cb) => { const n = Number(reclaim[cb.dataset.stCat]) || 0; cb.checked = n > 0 && cb.dataset.stCat !== "attachments"; cb.disabled = n === 0; });
    $("[data-st-auto-backups]").checked = Boolean(sum?.config?.autoCleanBackups);
    $("[data-st-auto-attachments]").checked = Boolean(sum?.config?.autoCleanAttachments);
    $("[data-st-legacy]").hidden = !sum?.categories?.legacyBrowserProfile?.exists;
    if (sum?.categories?.voiceModels) renderModelsDir(sum.categories.voiceModels);
    $("[data-st-dismiss]")?.addEventListener("click", async () => { try { await api("/api/storage/config", { clearNotice: true }); refresh(); } catch (e) { toast(e.message, { error: true }); } });
  }
  async function act(action, extra = {}) {
    if (!sum?.planId) await refresh();
    try {
      const r = await api("/api/storage/clean", { planId: sum?.planId, action, ...extra });
      show($("[data-st-msg]"), cleanResultHtml(r, esc));
      await refresh();
      show($("[data-st-msg]"), cleanResultHtml(r, esc));
    } catch (e) {
      show($("[data-st-msg]"), esc(e?.message || "Cleanup failed"));
      if (/expired/i.test(String(e?.message))) refresh();
    }
  }
  $("[data-st-preview]").onclick = () => refresh();
  $("[data-st-clean]").onclick = () => {
    const categories = [...host.querySelectorAll("[data-st-cat]")].filter((cb) => cb.checked && !cb.disabled).map((cb) => cb.dataset.stCat);
    if (!categories.length) { show($("[data-st-msg]"), "Pick at least one category to clean."); return; }
    act("clean", { categories });
  };
  $("[data-st-empty]").onclick = () => { $("[data-st-empty-confirm]").hidden = false; };
  $("[data-st-empty-no]").onclick = () => { $("[data-st-empty-confirm]").hidden = true; };
  $("[data-st-empty-yes]").onclick = () => { $("[data-st-empty-confirm]").hidden = true; act("purge_quarantine", { confirm: true }); };
  $("[data-st-restore]").onclick = () => act("restore_quarantine");
  $("[data-st-legacy-btn]").onclick = () => { $("[data-st-legacy-confirm]").hidden = false; };
  $("[data-st-legacy-no]").onclick = () => { $("[data-st-legacy-confirm]").hidden = true; };
  $("[data-st-legacy-yes]").onclick = () => { $("[data-st-legacy-confirm]").hidden = true; act("clean", { categories: ["legacy_browser_profile"], confirm: true }); };
  const setCfg = (patch) => api("/api/storage/config", patch).then(() => toast("Saved")).catch((e) => toast(e.message, { error: true }));
  $("[data-st-auto-backups]").onchange = (e) => setCfg({ autoCleanBackups: e.target.checked });
  $("[data-st-auto-attachments]").onchange = (e) => setCfg({ autoCleanAttachments: e.target.checked });

  // ---- SET-06 machine-local custom models folder
  const mdMsg = (html) => show($("[data-st-md-msg]"), html);
  const applyDir = async (body) => {
    mdMsg("Working… (models are copied and verified before anything old is removed)");
    try {
      const r = await api("/api/voice/models/dir", body);
      renderModelsDir(r.modelsDir);
      const moved = (r.moved || []).length; const adopted = (r.adopted || []).length;
      mdMsg(esc(`Models folder updated${moved ? ` · moved ${moved}` : ""}${adopted ? ` · found ${adopted} already there` : ""}.`));
      window.dispatchEvent(new CustomEvent("hmd:voiceModels", { detail: { models: r.models } }));
    } catch (e) { mdMsg(esc(e?.message || "Could not change the models folder")); }
  };
  $("[data-st-md-apply]").onclick = () => {
    const p = $("[data-st-md-path]").value.trim();
    if (!p) { mdMsg("Type or browse to a folder first."); return; }
    applyDir({ path: p, migrate: !$("[data-st-md-switch]").checked });
  };
  $("[data-st-md-reset]").onclick = () => applyDir({ reset: true, migrate: !$("[data-st-md-switch]").checked });
  const browse = $("[data-st-md-browse]");
  if (browse && typeof pickFolder === "function") {
    browse.hidden = false;
    browse.onclick = async () => { try { const picked = await pickFolder("Select a folder for offline voice models"); if (picked) $("[data-st-md-path]").value = picked; } catch { /* cancelled */ } };
  }
  api("/api/voice/models").then((r) => { if (host.isConnected) renderModelsDir(r?.modelsDir); }).catch(() => {});
  refresh();
  return { refresh };
}
