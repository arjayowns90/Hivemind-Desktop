// v1.3.16 Options panel: Unified Browser Data Import (Bookmarks & History) + Encrypted Local Password Vault (CSV & Autofill)
// Matches Style 2 Grouped Minimalist Cards visual grammar. Zero plaintext passwords rendered unless explicitly revealed.
import { api, apiDelete, esc, toast } from "./api.js";

export function mountBrowserImportPanel(container) {
  if (!container) return;
  let browsers = [];
  let selectedBrowsers = new Set();
  let importBm = true;
  let importHist = true;
  let importing = false;
  let lastSummary = "";

  let vaultItems = [];
  let vaultTotal = 0;
  let vaultConflicts = 0;
  let vaultEnc = "Windows DPAPI (CurrentUser)";
  let vaultQuery = "";
  let addOpen = false;
  const revealed = new Map(); // id -> plaintext password (cleared when re-rendering or toggled off)

  function render() {
    if (!container.isConnected) return;
    const browserRows = browsers.length
      ? browsers.map((b) => {
          const chk = selectedBrowsers.has(b.id) ? " checked" : "";
          const meta = b.detected
            ? `<span class="bi-tag ok">Detected${b.profileCount > 1 ? ` · ${b.profileCount} profiles` : ""}</span>`
            : `<span class="bi-tag muted">Not found</span>`;
          return `<label class="bi-brow${b.detected ? "" : " missing"}">
            <input type="checkbox" data-bi-browser="${esc(b.id)}"${chk}${b.detected ? "" : " disabled"}>
            <span class="bi-bname">${esc(b.label)}</span>
            ${meta}
          </label>`;
        }).join("")
      : `<div class="desc" style="margin:0">Scanning installed browsers…</div>`;

    const vaultRows = vaultItems.length
      ? vaultItems.map((it) => {
          const revPw = revealed.get(it.id);
          const conflictPill = it.conflict
            ? `<span class="bi-conflict" title="${esc(it.conflictSource ? `From ${it.conflictSource}` : it.conflict)}">${esc(it.conflict)}</span>`
            : "";
          return `<div class="bi-vrow" data-vid="${esc(it.id)}">
            <div class="bi-vmain">
              <div class="bi-vhead"><span class="bi-vsite">${esc(it.name)}</span>${conflictPill}</div>
              <div class="bi-vsub">${esc(it.username || "(no username)")} · <span class="bi-vorig">${esc(it.origin)}</span></div>
              ${revPw ? `<div class="bi-vpw"><code>${esc(revPw)}</code></div>` : ""}
            </div>
            <div class="bi-vacts">
              <button type="button" class="btn-sm" data-bi-reveal="${esc(it.id)}">${revPw ? "Hide" : "Reveal"}</button>
              <button type="button" class="btn-sm" data-bi-copy="${esc(it.id)}">Copy</button>
              <button type="button" class="btn-sm danger" data-bi-del="${esc(it.id)}">Delete</button>
            </div>
          </div>`;
        }).join("")
      : `<div class="desc" style="margin:4px 0 0">${vaultQuery ? "No saved logins match that filter." : "No saved passwords yet. Import a CSV from Chrome, Edge, Opera GX, Brave, Vivaldi, Firefox, Bitwarden, or 1Password — or add one manually."}</div>`;

    container.innerHTML = `
      <div class="set-sec">
        <h3>Import Browser Bookmarks &amp; History</h3>
        <div class="opt-card opt-card-pad">
          <p class="desc" style="margin:0 0 10px">Selected browsers merge into one unified Hivemind Desktop browser library (exact matches deduplicate automatically; duplicates with different titles or URLs are kept and clearly tagged).</p>
          <div class="bi-grid">${browserRows}</div>
          <div class="bi-opts">
            <label class="bi-chk"><input type="checkbox" data-bi-bm${importBm ? " checked" : ""}> Bookmarks</label>
            <label class="bi-chk"><input type="checkbox" data-bi-hist${importHist ? " checked" : ""}> Browsing History</label>
            <button type="button" class="btn-primary" data-bi-run${importing || !selectedBrowsers.size || (!importBm && !importHist) ? " disabled" : ""}>${importing ? "Importing…" : "Import Selected"}</button>
          </div>
          ${lastSummary ? `<div class="bi-summary">${esc(lastSummary)}</div>` : ""}
        </div>
      </div>

      <div class="set-sec">
        <h3>Local Password Vault &amp; 1-Click Autofill</h3>
        <div class="opt-card opt-card-pad">
          <p class="desc" style="margin:0 0 10px">Encrypted locally on this PC with <b>${esc(vaultEnc)}</b> (${vaultTotal} saved${vaultConflicts ? `, ${vaultConflicts} duplicate conflict${vaultConflicts === 1 ? "" : "s"}` : ""}). When a page has saved logins, click the <b>🔑</b> button or your Google Profile badge to autofill in one click.</p>
          <div class="bi-vbar">
            <input type="file" accept=".csv,text/csv" data-bi-csv-file hidden>
            <button type="button" class="btn-primary" data-bi-csv-btn>Import Passwords (.csv)</button>
            <button type="button" class="btn-sm" data-bi-add-toggle>${addOpen ? "Cancel" : "+ Add Login"}</button>
            <input type="search" class="bi-vsearch" data-bi-vsearch placeholder="Filter sites or usernames…" value="${esc(vaultQuery)}">
          </div>
          ${addOpen ? `<form class="bi-add-form" data-bi-add-form autocomplete="off">
            <input type="text" name="url" placeholder="Site URL (e.g. https://github.com)" required>
            <input type="text" name="username" placeholder="Username or email">
            <input type="password" name="password" placeholder="Password" required>
            <button type="submit" class="btn-primary">Save</button>
          </form>` : ""}
          <div class="bi-vlist">${vaultRows}</div>
          <p class="desc" style="margin:10px 0 0;font-size:11px">Tip: After importing a browser password export (.csv), delete that temporary CSV file from your Downloads folder — Hivemind Desktop keeps only the encrypted copy.</p>
        </div>
      </div>`;

    wireEvents();
  }

  function wireEvents() {
    for (const cb of container.querySelectorAll("[data-bi-browser]")) {
      cb.onchange = () => {
        if (cb.checked) selectedBrowsers.add(cb.dataset.biBrowser);
        else selectedBrowsers.delete(cb.dataset.biBrowser);
        const runBtn = container.querySelector("[data-bi-run]");
        if (runBtn) runBtn.disabled = importing || !selectedBrowsers.size || (!importBm && !importHist);
      };
    }
    const bmCb = container.querySelector("[data-bi-bm]");
    if (bmCb) bmCb.onchange = () => { importBm = bmCb.checked; render(); };
    const histCb = container.querySelector("[data-bi-hist]");
    if (histCb) histCb.onchange = () => { importHist = histCb.checked; render(); };

    const runBtn = container.querySelector("[data-bi-run]");
    if (runBtn) runBtn.onclick = async () => {
      if (importing || !selectedBrowsers.size) return;
      importing = true;
      render();
      try {
        const res = await api("/api/browser-data/import", {
          method: "POST",
          body: { browsers: [...selectedBrowsers], bookmarks: importBm, history: importHist },
        });
        const parts = [];
        if (importBm) {
          parts.push(`${res.bookmarksAdded || 0} bookmark${res.bookmarksAdded === 1 ? "" : "s"} added`
            + (res.bookmarksConflicts ? ` (${res.bookmarksConflicts} duplicate conflict${res.bookmarksConflicts === 1 ? "" : "s"} tagged)` : ""));
        }
        if (importHist) {
          parts.push(`${res.historyAdded || 0} history item${res.historyAdded === 1 ? "" : "s"} added`
            + (res.historyMerged ? `, ${res.historyMerged} merged` : ""));
        }
        lastSummary = `Done: ${parts.join(" · ")}.`;
        toast(lastSummary, { ms: 3200 });
      } catch (err) {
        lastSummary = `Import failed: ${String(err?.message || err)}`;
        toast(lastSummary, { error: true });
      } finally {
        importing = false;
        render();
      }
    };

    const csvFile = container.querySelector("[data-bi-csv-file]");
    const csvBtn = container.querySelector("[data-bi-csv-btn]");
    if (csvBtn && csvFile) {
      csvBtn.onclick = () => csvFile.click();
      csvFile.onchange = async () => {
        const f = csvFile.files?.[0];
        csvFile.value = "";
        if (!f) return;
        try {
          const text = await f.text();
          const res = await api("/api/browser-data/vault/import-csv", {
            method: "POST",
            body: { csv: text, sourceLabel: f.name || "CSV import" },
          });
          const msg = `Imported ${res.added || 0} login${res.added === 1 ? "" : "s"}`
            + (res.skipped ? `, ${res.skipped} exact duplicate${res.skipped === 1 ? "" : "s"} skipped` : "")
            + (res.conflicts ? `, ${res.conflicts} conflict${res.conflicts === 1 ? "" : "s"} flagged` : "")
            + ". Remember to delete your exported CSV file.";
          toast(msg, { ms: 4500 });
          await refreshVault();
        } catch (err) {
          toast(`CSV import failed: ${String(err?.message || err)}`, { error: true });
        }
      };
    }

    const addTog = container.querySelector("[data-bi-add-toggle]");
    if (addTog) addTog.onclick = () => { addOpen = !addOpen; render(); };

    const addForm = container.querySelector("[data-bi-add-form]");
    if (addForm) addForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(addForm);
      try {
        await api("/api/browser-data/vault/entry", {
          method: "POST",
          body: {
            url: String(fd.get("url") || "").trim(),
            username: String(fd.get("username") || "").trim(),
            password: String(fd.get("password") || ""),
          },
        });
        addOpen = false;
        toast("Saved login to encrypted vault", { ms: 2000 });
        await refreshVault();
      } catch (err) {
        toast(String(err?.message || err), { error: true });
      }
    };

    const vs = container.querySelector("[data-bi-vsearch]");
    if (vs) {
      vs.oninput = () => {
        vaultQuery = vs.value;
        refreshVault({ keepFocus: true });
      };
    }

    for (const b of container.querySelectorAll("[data-bi-reveal]")) {
      b.onclick = async () => {
        const id = b.dataset.biReveal;
        if (revealed.has(id)) { revealed.delete(id); render(); return; }
        try {
          const r = await api("/api/browser-data/vault/reveal", { method: "POST", body: { id } });
          revealed.set(id, r.password || "");
          render();
        } catch (err) {
          toast(String(err?.message || err), { error: true });
        }
      };
    }

    for (const b of container.querySelectorAll("[data-bi-copy]")) {
      b.onclick = async () => {
        const id = b.dataset.biCopy;
        try {
          const r = await api("/api/browser-data/vault/reveal", { method: "POST", body: { id } });
          await navigator.clipboard.writeText(r.password || "");
          toast("Password copied to clipboard", { ms: 1600 });
        } catch (err) {
          toast(String(err?.message || err), { error: true });
        }
      };
    }

    for (const b of container.querySelectorAll("[data-bi-del]")) {
      b.onclick = async () => {
        const id = b.dataset.biDel;
        try {
          await apiDelete(`/api/browser-data/vault/entry/${encodeURIComponent(id)}`);
          revealed.delete(id);
          await refreshVault();
        } catch (err) {
          toast(String(err?.message || err), { error: true });
        }
      };
    }
  }

  async function refreshVault({ keepFocus = false } = {}) {
    try {
      const q = vaultQuery ? `?q=${encodeURIComponent(vaultQuery)}` : "";
      const res = await api(`/api/browser-data/vault${q}`);
      vaultItems = Array.isArray(res?.items) ? res.items : [];
      vaultTotal = Number(res?.total) || 0;
      vaultConflicts = Number(res?.conflicts) || 0;
      if (res?.encryptedWith) vaultEnc = res.encryptedWith;
    } catch { /* ignore */ }
    const selStart = keepFocus ? container.querySelector("[data-bi-vsearch]")?.selectionStart : null;
    render();
    if (keepFocus) {
      const inp = container.querySelector("[data-bi-vsearch]");
      if (inp) { inp.focus(); if (selStart != null) inp.setSelectionRange(selStart, selStart); }
    }
  }

  render();
  api("/api/browser-data/import/detect")
    .then((res) => {
      browsers = Array.isArray(res?.browsers) ? res.browsers : [];
      selectedBrowsers = new Set(browsers.filter((b) => b.detected).map((b) => b.id));
      render();
    })
    .catch(() => {});
  refreshVault();
}
