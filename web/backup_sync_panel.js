// v2.0.0 Phase 1 (Pass 1D) Options › General › Backup & Sync.
// Card 1: one password-encrypted `.hmdbackup` file (export / inspect / restore).
// Card 2: folder sync via immutable encrypted snapshots in a user-chosen synced folder (publish / check status).
// Reuses the Style 2 Grouped Minimalist Card grammar (set-sec / opt-card / field / bi-* helpers) — no new CSS.
// Privacy: passwords are read from the input at click time, sent once to the local backend, then cleared. They are
// never logged, never persisted to web storage, and never rendered back. Every dynamic string goes through esc().
import { api as defaultApi, esc as defaultEsc, toast as defaultToast } from "./api.js";

const MIN_PASSWORD = 4;

export function backupSyncCardHtml() {
  return `
    <div class="set-sec" data-bs-root>
      <h3>Encrypted Backup (.hmdbackup)</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Save or restore one password-encrypted file containing your chats, settings, learned words, and bookmarks. Passwords are re-wrapped under your backup password so they work on another PC. Rules, MCP servers, ad-block, CLI watcher and installed plugins are included; paired remote devices and this PC's vault keys stay machine-local.</p>
        <div data-bs-export-form>
          <label class="field">Output file path<input type="text" data-bs-export-path placeholder="Full path ending in .hmdbackup" spellcheck="false"></label>
          <label class="field">Backup password<input type="password" data-bs-export-pw minlength="${MIN_PASSWORD}" autocomplete="new-password" placeholder="At least ${MIN_PASSWORD} characters"></label>
          <div class="bi-opts" style="margin-top:8px">
            <label class="bi-chk"><input type="checkbox" data-bs-export-vault checked> Include encrypted password vault</label>
            <button type="button" class="btn-primary" data-bs-export>Export Backup</button>
          </div>
        </div>
        <div class="bi-summary" data-bs-export-msg hidden></div>

        <div data-bs-restore-form style="margin-top:14px">
          <label class="field">Backup file path<input type="text" data-bs-restore-path placeholder="Full path to a .hmdbackup file" spellcheck="false"></label>
          <div class="bi-opts" style="margin-top:8px">
            <button type="button" class="btn-sm" data-bs-inspect>Inspect</button>
          </div>
          <div class="bi-summary" data-bs-inspect-out hidden></div>
          <label class="field" style="margin-top:8px">Backup password<input type="password" data-bs-restore-pw autocomplete="off"></label>
          <div class="bi-opts" style="margin-top:8px">
            <button type="button" class="btn-primary" data-bs-restore>Restore Backup</button>
          </div>
          <div class="bi-summary" data-bs-restore-confirm hidden>
            <p class="desc" style="margin:0 0 8px">Restoring replaces this PC's chats, settings, learned words, and bookmarks with the contents of the backup file. Continue?</p>
            <div class="bi-opts">
              <button type="button" class="btn-sm danger" data-bs-restore-yes>Yes, restore</button>
              <button type="button" class="btn-sm" data-bs-restore-no>Cancel</button>
            </div>
          </div>
        </div>
        <div class="bi-summary" data-bs-restore-msg hidden></div>
      </div>
    </div>

    <div class="set-sec">
      <h3>Folder Sync (Snapshots)</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Point to a synced folder (OneDrive, Google Drive, or Dropbox). Hivemind publishes separate encrypted snapshots — your live database never sits inside the synced folder.</p>
        <div data-bs-sync-form>
          <label class="field">Sync folder path<input type="text" data-bs-sync-dir placeholder="Folder inside your synced drive" spellcheck="false"></label>
          <div class="bi-opts" style="margin-top:8px">
            <button type="button" class="btn-sm" data-bs-browse hidden>Browse…</button>
          </div>
          <label class="field" style="margin-top:8px">Snapshot password<input type="password" data-bs-sync-pw minlength="${MIN_PASSWORD}" autocomplete="new-password" placeholder="At least ${MIN_PASSWORD} characters"></label>
          <div class="bi-opts" style="margin-top:8px">
            <label class="bi-chk"><input type="checkbox" data-bs-sync-vault> Include password vault</label>
            <button type="button" class="btn-primary" data-bs-publish>Publish Snapshot</button>
            <button type="button" class="btn-sm" data-bs-check>Check Sync Folder</button>
          </div>
        </div>
        <div class="bi-summary" data-bs-sync-msg hidden></div>
        <div data-bs-sync-status></div>
      </div>
    </div>`;
}

const errText = (err) => String(err?.message || err || "request failed");

function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return "";
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

const MEDIA_WHY = Object.freeze({ exceeds_backup_cap: "over the size ceiling", unsafe_name: "unusual name", link: "a link to another place", not_a_file: "not a file", checksum_mismatch: "damaged in the backup", ENOENT: "file is gone" });
/** v2.11.0 (MED-06): the first ten left-out reference files, each with its reason. */
const mediaNames = (list, esc) => `${list.slice(0, 10).map((x) => `${esc(x?.name || "?")} (${esc(MEDIA_WHY[x?.reason] || "could not be read")}${x?.size != null ? `, ${esc(fmtBytes(x.size))}` : ""})`).join(", ")}${list.length > 10 ? ` and ${esc(list.length - 10)} more` : ""}`;

/**
 * v2.4.2 (DAT-03 / H1): export result. Lists what was included and, whenever ANY attachment was left out, a clear
 * warning with the count and the first file names (never a silent success).
 */
export function exportResultHtml(res, esc = defaultEsc, fallbackPath = "") {
  const size = fmtBytes(res?.bytes);
  const inc = Number(res?.includedAttachments);
  const parts = [`Backup saved to <code>${esc(res?.outPath || fallbackPath)}</code>${size ? ` (${esc(size)})` : ""}.`];
  if (Number.isFinite(inc)) parts.push(`<br><small data-bs-export-included>${esc(inc)} attachment${inc === 1 ? "" : "s"} (${esc(fmtBytes(res?.includedAttachmentBytes) || "0 B")})${Number(res?.includedPluginFiles) ? ` · ${esc(res.includedPluginFiles)} plugin file${res.includedPluginFiles === 1 ? "" : "s"}` : ""}${Array.isArray(res?.includedStores) && res.includedStores.length ? ` · ${esc(res.includedStores.length)} settings store${res.includedStores.length === 1 ? "" : "s"}` : ""}</small>`);
  const skipped = Array.isArray(res?.skippedAttachments) ? res.skippedAttachments : [];
  if (skipped.length) {
    const names = skipped.slice(0, 10).map((x) => `${esc(x?.name || "?")}${x?.size != null ? ` (${esc(fmtBytes(x.size))})` : ""}`).join(", ");
    parts.push(`<br><b class="kb-warn" data-bs-export-skipped role="alert">⚠ ${esc(skipped.length)} attachment${skipped.length === 1 ? " was" : "s were"} NOT included in this backup${res?.attachmentCapBytes ? ` (size ceiling ${esc(fmtBytes(res.attachmentCapBytes))})` : ""}: ${names}${skipped.length > 10 ? ` and ${esc(skipped.length - 10)} more` : ""}.</b>`);
  }
  // v2.11.0 (MED-06): Media Studio references travel, finished renders stay on this PC and are always named
  if (Number(res?.includedMediaFiles)) parts.push(`<br><small data-bs-media-included>${esc(res.includedMediaFiles)} Media Studio reference file${res.includedMediaFiles === 1 ? "" : "s"} (${esc(fmtBytes(res.includedMediaBytes) || "0 B")})</small>`);
  const missedMedia = Array.isArray(res?.skippedMediaFiles) ? res.skippedMediaFiles : [];
  if (missedMedia.length) parts.push(`<br><b class="kb-warn" data-bs-media-skipped role="alert">${esc(missedMedia.length)} Media Studio reference file${missedMedia.length === 1 ? " was" : "s were"} NOT included${res?.mediaCapBytes ? ` (size ceiling ${esc(fmtBytes(res.mediaCapBytes))})` : ""}: ${mediaNames(missedMedia, esc)}.</b>`);
  const renders = res?.excludedRenders;
  if (Number(renders?.count)) parts.push(`<br><b class="kb-warn" data-bs-renders-excluded role="alert">${esc(renders.count)} finished Media Studio render${renders.count === 1 ? " is" : "s are"} NOT in this backup (${esc(fmtBytes(renders.bytes) || "0 B")}). Copy ${renders.count === 1 ? "it" : "them"} yourself from <code>${esc(renders.folder || "")}</code>.</b>`);
  if (res?.sha256) parts.push(`<br><small>SHA-256 ${esc(res.sha256)}</small>`);
  return parts.join("");
}

/** Plain header summary (primitive values only, capped) — every key and value escaped. */
export function headerSummaryHtml(header, esc = defaultEsc) {
  if (!header || typeof header !== "object") return "";
  const rows = Object.entries(header)
    .filter(([, v]) => v == null || ["string", "number", "boolean"].includes(typeof v))
    .slice(0, 12)
    .map(([k, v]) => `<div><b>${esc(k)}</b>: ${esc(v == null ? "—" : String(v))}</div>`);
  return rows.join("");
}

const deviceIdOf = (d) => (d && typeof d === "object" ? String(d.deviceId ?? d.id ?? "") : String(d ?? ""));

/** Render the folder-sync status + snapshot list. Snapshots are referenced by index (never by raw path in markup). */
export function syncStatusHtml(res, esc = defaultEsc) {
  const status = String(res?.status || "");
  const snaps = Array.isArray(res?.snapshots) ? res.snapshots : [];
  const diverging = new Set((Array.isArray(res?.divergingDevices) ? res.divergingDevices : []).map(deviceIdOf).filter(Boolean));
  let banner = "";
  if (status === "conflict") {
    const list = [...diverging].map((d) => `<span class="bi-conflict">${esc(d)}</span>`).join(" ");
    banner = `<div class="bi-summary" data-bs-conflict role="alert"><b>Conflict:</b> more than one device published changes since the last sync${list ? `: ${list}` : ""}. Nothing was overwritten — choose which snapshot to restore below.</div>`;
  } else if (status === "remote_ahead") {
    banner = `<div class="bi-summary" data-bs-remote-ahead>A newer snapshot from another device is available. Use <b>Fill into Restore</b> to restore it.</div>`;
  } else if (status === "up_to_date") {
    banner = `<div class="bi-summary" data-bs-up-to-date>Up to date — no newer snapshots from other devices.</div>`;
  } else if (status) {
    banner = `<div class="bi-summary">Status: ${esc(status)}</div>`;
  }
  const rows = snaps.map((s, i) => {
    const dev = deviceIdOf(s);
    const tag = diverging.has(dev) ? ` <span class="bi-conflict">diverging</span>` : "";
    const meta = [
      dev ? `device ${esc(dev)}` : "",
      s?.revision != null ? `rev ${esc(s.revision)}` : "",
      s?.bytes != null ? esc(fmtBytes(s.bytes)) : "",
      s?.createdAt || s?.ts ? esc(s.createdAt || s.ts) : "",
    ].filter(Boolean).join(" · ");
    return `<div class="bi-vrow" data-bs-snap="${i}">
      <div class="bi-vmain">
        <div class="bi-vhead"><span class="bi-vsite">${esc(s?.filename || "(unnamed snapshot)")}</span>${tag}</div>
        <div class="bi-vsub">${meta}</div>
      </div>
      <div class="bi-vacts"><button type="button" class="btn-sm" data-bs-fill="${i}">Fill into Restore</button></div>
    </div>`;
  }).join("");
  const list = snaps.length
    ? `<div class="bi-vlist" style="margin-top:10px">${rows}</div>`
    : (status ? `<div class="desc" style="margin:8px 0 0">No snapshots in this folder yet.</div>` : "");
  return banner + list;
}

function joinPath(dir, name) {
  const d = String(dir || "");
  if (!d) return String(name || "");
  const sep = d.includes("\\") && !d.includes("/") ? "\\" : "/";
  return /[\\/]$/.test(d) ? `${d}${name}` : `${d}${sep}${name}`;
}

export function wireBackupSyncCard(container, { api = defaultApi, toast = defaultToast, esc = defaultEsc, pickFolder = null } = {}) {
  if (!container) return null;
  const q = (sel) => container.querySelector(sel);
  const show = (el, html) => { if (!el) return; el.innerHTML = html; el.hidden = !html; };
  let busy = false;
  let snapshots = [];
  let lastSyncDir = "";

  const exportPath = q("[data-bs-export-path]");
  const exportPw = q("[data-bs-export-pw]");
  const exportVault = q("[data-bs-export-vault]");
  const exportMsg = q("[data-bs-export-msg]");
  const restorePath = q("[data-bs-restore-path]");
  const restorePw = q("[data-bs-restore-pw]");
  const inspectOut = q("[data-bs-inspect-out]");
  const restoreConfirm = q("[data-bs-restore-confirm]");
  const restoreMsg = q("[data-bs-restore-msg]");
  const syncDir = q("[data-bs-sync-dir]");
  const syncPw = q("[data-bs-sync-pw]");
  const syncVault = q("[data-bs-sync-vault]");
  const syncMsg = q("[data-bs-sync-msg]");
  const syncStatus = q("[data-bs-sync-status]");

  async function guarded(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } finally { busy = false; }
  }

  const exportBtn = q("[data-bs-export]");
  if (exportBtn) exportBtn.onclick = () => guarded(async () => {
    const outPath = String(exportPath?.value || "").trim();
    const password = String(exportPw?.value || "");
    if (!outPath) { toast("Enter an output file path", { error: true }); return; }
    if (password.length < MIN_PASSWORD) { toast(`Backup password must be at least ${MIN_PASSWORD} characters`, { error: true }); return; }
    try {
      const res = await api("/api/backup/export", { outPath, password, includeVault: Boolean(exportVault?.checked) });
      if (exportPw) exportPw.value = "";
      show(exportMsg, exportResultHtml(res, esc, outPath));
      const skipped = Array.isArray(res?.skippedAttachments) ? res.skippedAttachments.length : 0;
      if (skipped) toast(`Backup saved, but ${skipped} attachment${skipped === 1 ? " was" : "s were"} NOT included`, { error: true, ms: 6000 });
      else toast("Encrypted backup saved", { ms: 2600 });
    } catch (err) {
      show(exportMsg, `Export failed: ${esc(errText(err))}`);
      toast("Backup export failed", { error: true });
    }
  });

  const inspectBtn = q("[data-bs-inspect]");
  if (inspectBtn) inspectBtn.onclick = () => guarded(async () => {
    const filePath = String(restorePath?.value || "").trim();
    if (!filePath) { toast("Enter a backup file path", { error: true }); return; }
    try {
      const res = await api("/api/backup/inspect", { filePath });
      if (!res?.valid) { show(inspectOut, `Not a valid backup file${res?.error ? `: ${esc(res.error)}` : "."}`); return; }
      const size = fmtBytes(res?.bytes);
      show(inspectOut, `<div><b>Valid backup</b>${size ? ` · ${esc(size)}` : ""}</div>${headerSummaryHtml(res.header, esc)}`);
    } catch (err) {
      show(inspectOut, `Inspect failed: ${esc(errText(err))}`);
    }
  });

  const restoreBtn = q("[data-bs-restore]");
  if (restoreBtn) restoreBtn.onclick = () => {
    if (!String(restorePath?.value || "").trim()) { toast("Enter a backup file path", { error: true }); return; }
    if (!String(restorePw?.value || "")) { toast("Enter the backup password", { error: true }); return; }
    if (restoreConfirm) restoreConfirm.hidden = false;
  };
  const restoreNo = q("[data-bs-restore-no]");
  if (restoreNo) restoreNo.onclick = () => { if (restoreConfirm) restoreConfirm.hidden = true; };
  const restoreYes = q("[data-bs-restore-yes]");
  if (restoreYes) restoreYes.onclick = () => guarded(async () => {
    if (restoreConfirm) restoreConfirm.hidden = true;
    const filePath = String(restorePath?.value || "").trim();
    const password = String(restorePw?.value || "");
    if (!filePath || !password) return;
    try {
      const res = await api("/api/backup/restore", { filePath, password });
      if (restorePw) restorePw.value = "";
      const vaultN = Number(res?.restoredVaultCount) || 0;
      const lostMedia = Array.isArray(res?.skippedMediaFiles) ? res.skippedMediaFiles : [];
      show(restoreMsg, `<b>Restore complete</b>${res?.sourceType ? ` (${esc(res.sourceType)})` : ""}${vaultN ? ` · ${esc(vaultN)} saved login${vaultN === 1 ? "" : "s"} restored` : ""}. <b>Restart Hivemind Desktop after restoring</b> to load the restored data.${lostMedia.length ? `<br><b class="kb-warn" data-bs-restore-media-skipped role="alert">${esc(lostMedia.length)} Media Studio reference file${lostMedia.length === 1 ? " is" : "s are"} not in this restore: ${mediaNames(lostMedia, esc)}.</b>` : ""}`);
      toast("Restore complete — restart Hivemind Desktop", { ms: 4500 });
    } catch (err) {
      show(restoreMsg, `Restore failed: ${esc(errText(err))}`);
      toast("Restore failed", { error: true });
    }
  });

  const browseBtn = q("[data-bs-browse]");
  if (browseBtn && typeof pickFolder === "function") {
    browseBtn.hidden = false;
    browseBtn.onclick = async () => {
      try {
        const picked = await pickFolder("Select your synced backup folder");
        const dir = typeof picked === "string" ? picked : picked?.path;
        if (dir && syncDir) syncDir.value = dir;
      } catch (err) {
        toast(errText(err), { error: true });
      }
    };
  }

  const publishBtn = q("[data-bs-publish]");
  if (publishBtn) publishBtn.onclick = () => guarded(async () => {
    const dir = String(syncDir?.value || "").trim();
    const password = String(syncPw?.value || "");
    if (!dir) { toast("Choose a sync folder first", { error: true }); return; }
    if (password.length < MIN_PASSWORD) { toast(`Snapshot password must be at least ${MIN_PASSWORD} characters`, { error: true }); return; }
    try {
      const res = await api("/api/sync/publish", { syncDir: dir, password, includeVault: Boolean(syncVault?.checked) });
      if (syncPw) syncPw.value = "";
      const pruned = Number(res?.pruned) || 0;
      show(syncMsg, `Published <code>${esc(res?.filename || "snapshot")}</code>${res?.revision != null ? ` · revision ${esc(res.revision)}` : ""}${pruned ? ` · ${esc(pruned)} old snapshot${pruned === 1 ? "" : "s"} pruned` : ""}.`);
      toast("Snapshot published", { ms: 2600 });
    } catch (err) {
      show(syncMsg, `Publish failed: ${esc(errText(err))}`);
      toast("Snapshot publish failed", { error: true });
    }
  });

  const checkBtn = q("[data-bs-check]");
  if (checkBtn) checkBtn.onclick = () => guarded(async () => {
    const dir = String(syncDir?.value || "").trim();
    if (!dir) { toast("Choose a sync folder first", { error: true }); return; }
    try {
      const res = await api("/api/sync/status", { syncDir: dir });
      snapshots = Array.isArray(res?.snapshots) ? res.snapshots : [];
      lastSyncDir = dir;
      show(syncMsg, "");
      if (syncStatus) syncStatus.innerHTML = syncStatusHtml(res, esc);
    } catch (err) {
      snapshots = [];
      if (syncStatus) syncStatus.innerHTML = "";
      show(syncMsg, `Sync check failed: ${esc(errText(err))}`);
    }
  });

  // Delegated: one handler for every "Fill into Restore" button. Never restores by itself — the user still
  // enters the password and confirms in the Restore section.
  if (syncStatus) syncStatus.onclick = (e) => {
    const btn = e?.target?.closest?.("[data-bs-fill]");
    if (!btn) return;
    const snap = snapshots[Number(btn.getAttribute?.("data-bs-fill") ?? btn.dataset?.bsFill)];
    if (!snap) return;
    const fp = snap.filePath || joinPath(lastSyncDir, snap.filename || "");
    if (restorePath) { restorePath.value = fp; restorePath.focus?.(); }
    show(inspectOut, "");
    toast("Snapshot filled into Restore — enter its password, then Restore Backup", { ms: 3200 });
  };

  return { snapshots: () => snapshots.slice() };
}

/** Options › General › Backup & Sync section mount (self-contained, like the Browser Import panel). */
export function mountBackupSyncPanel(container, deps = {}) {
  if (!container) return null;
  container.innerHTML = backupSyncCardHtml();
  return wireBackupSyncCard(container, deps);
}
