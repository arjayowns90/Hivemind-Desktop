// v1.2.34 one-click update UI: the top-bar "Update to vX.Y.Z" button and the small floating progress card
// (Downloading · 64 % -> Installing - restarting). The server does the work (server/update_installer.mjs); its
// "update_progress" events drive this card.

const ACTIVE = new Set(["downloading", "verifying", "installing", "pending"]); // v2.1.4 "pending" = waiting for working bees
export const UPDATE_PENDING_TITLE = "Active bees still working — will update once the next step completes";
export const isUpdating = (p) => ACTIVE.has(p?.stage);
export const updateButtonText = (s) => (s?.enabled && s.updateAvailable && s.latest ? `Update to v${s.latest}` : "");
const mb = (n) => `${(n / 1048576).toFixed(n < 104857600 ? 1 : 0)} MB`;

/** What the card says: { title, detail, pct, indeterminate, action } or null when there is nothing to show. */
export function updateCardView(p) {
  const v = p?.version ? ` v${p.version}` : "";
  const pct = Math.max(0, Math.min(100, Math.round(Number(p?.pct) || 0)));
  if (p?.stage === "pending") {
    const n = Math.max(0, Number(p.active) || 0);
    return { title: UPDATE_PENDING_TITLE, detail: `${n ? `${n} still working` : "Finishing up"} · new work is paused and resumes after the restart`, pct: 0, indeterminate: true, action: "pending", pending: true };
  }
  if (p?.stage === "downloading") {
    const known = p.totalBytes > 0;
    return { title: `Downloading${v}${known ? ` · ${pct}%` : "…"}`, detail: known ? `${mb(p.downloadedBytes || 0)} of ${mb(p.totalBytes)}` : mb(p.downloadedBytes || 0), pct, indeterminate: !known, action: "cancel" };
  }
  if (p?.stage === "verifying") return { title: `Checking${v}…`, detail: "Making sure the download is complete", pct: 100, indeterminate: false, action: null };
  if (p?.stage === "installing") return { title: "Installing update — restarting…", detail: "Hivemind closes and opens again by itself", pct: 100, indeterminate: true, action: null };
  if (p?.stage === "error") return { title: "Update failed — nothing was changed", detail: String(p.error || "Unknown error"), pct: 0, indeterminate: false, action: "retry", error: true };
  return null; // idle / cancelled
}

/**
 * createUpdateUi({ button, api, toast, confirmStart, openRelease, quit, doc }) -> { setStatus, progress, start }
 * confirmStart(): resolves false to stop before anything is downloaded (bees still working).
 */
export function createUpdateUi({ button, api, toast, confirmStart = async () => true, openRelease = () => {}, quit = () => {}, doc = document } = {}) {
  let status = null; let last = { stage: "idle" }; let card = null; let quitting = false; let starting = false;
  const syncButton = () => {
    const text = updateButtonText(status);
    button.hidden = !text; button.textContent = text; button.disabled = isUpdating(last);
  };
  const drop = () => { card?.remove(); card = null; };
  const onClick = async (e) => {
    const act = e.target.closest?.("[data-upd]")?.dataset.upd; if (!act) return;
    if (act === "close") { last = { stage: "idle" }; drop(); }
    else if (act === "retry") start();
    else if (act === "cancel") { e.target.disabled = true; try { await api("/api/updates/cancel", {}); } catch { /* it just finished: the next event says so */ } }
    else if (act === "restart") { // v2.1.4: stop the working bees now (their tasks are saved and resume after the restart)
      e.target.disabled = true;
      try { await api("/api/updates/restart-now", {}); } catch (err) { e.target.disabled = false; toast(`Could not restart: ${err?.message || err}`, { ms: 2600 }); }
    }
  };
  const draw = () => {
    const v = updateCardView(last);
    if (!v) { drop(); return; }
    const key = `${last.stage}|${v.action}|${v.indeterminate}`;
    if (!card) { card = doc.createElement("div"); card.className = "upd-card"; card.id = "updateCard"; card.setAttribute("role", "status"); card.addEventListener("click", onClick); doc.body.appendChild(card); }
    if (card.dataset.key !== key) {
      card.dataset.key = key; card.classList.toggle("err", Boolean(v.error)); card.classList.toggle("pend", Boolean(v.pending));
      const btn = v.action === "cancel" ? `<button type="button" data-upd="cancel">Cancel</button>` : v.action === "retry" ? `<button type="button" data-upd="retry">Try again</button><button type="button" data-upd="close" aria-label="Close">×</button>` : "";
      card.innerHTML = v.pending
        ? `<div class="upd-top"><b class="upd-title"></b></div><div class="upd-detail"></div><div class="upd-acts"><button type="button" data-upd="restart">Restart now</button><button type="button" data-upd="cancel">Cancel</button></div>`
        : `<div class="upd-top"><b class="upd-title"></b>${btn}</div>${v.error ? "" : `<div class="upd-bar${v.indeterminate ? " ind" : ""}" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></div>`}<div class="upd-detail"></div>`;
    }
    card.querySelector(".upd-title").textContent = v.title;
    card.querySelector(".upd-detail").textContent = v.detail;
    const bar = card.querySelector(".upd-bar");
    if (bar) { bar.setAttribute("aria-valuenow", String(v.pct)); bar.firstElementChild.style.width = v.indeterminate ? "" : `${v.pct}%`; }
  };
  function progress(p) {
    if (!p || typeof p !== "object") return;
    last = p; draw(); syncButton();
    if (p.stage === "cancelled") toast("Update cancelled", { ms: 1600 });
    if (p.stage === "installing" && p.restart && !quitting) { quitting = true; setTimeout(quit, 700); } // let the message be read
  }
  async function start() {
    if (starting || isUpdating(last)) return;
    if (status && !status.assetUrl) { openRelease(); return; } // a release without a Windows installer
    starting = true;
    try {
      if (!(await confirmStart())) return;
      const p = await api("/api/updates/install", {});
      if (p?.stage === "pending") pending(p.pending || {});
      else if (!isUpdating(last) || last.stage === "pending") progress(p); // an event may already have arrived
    } catch (e) { progress({ stage: "error", version: status?.latest, error: e?.message || String(e) }); }
    finally { starting = false; }
  }
  /** v2.1.4 "update_pending" view { pending, phase, active, version }: the waiting card, or gone once resolved. */
  function pending(v) {
    if (!v || typeof v !== "object") return;
    if (v.pending && v.phase === "waiting") { progress({ stage: "pending", version: v.version || status?.latest || null, active: v.active }); return; }
    if (!v.pending && last.stage === "pending") { progress({ stage: "idle" }); toast("Update cancelled — paused work resumed", { ms: 2200 }); }
  }
  button.addEventListener("click", start);
  return {
    start, progress, pending,
    setStatus(s) {
      status = s || null;
      if (s?.pending?.pending && s.pending.phase === "waiting") pending(s.pending);
      else if (isUpdating(s?.install) && !isUpdating(last)) progress(s.install);
      syncButton();
    },
    get status() { return status; },
  };
}

/** Settings › About: the update row ("Check for updates" + "Update to vX.Y.Z"). */
export function aboutUpdateHtml() {
  return `<div class="about-upd" data-about-upd><button type="button" class="btn sm" data-au-check>Check for updates</button><button type="button" class="btn sm primary" data-au-go hidden></button><span class="set-msg" data-au-msg role="status"></span></div>`;
}
/** One plain line for an update status. */
export function updateStatusLine(s) {
  if (!s) return "";
  if (s.error) return `Check failed: ${s.error}`;
  if (!s.repo) return "Update source unavailable";
  if (!s.enabled) return s.reason || "Automatic updates are disabled";
  if (s.updateAvailable) return s.assetUrl ? `v${s.latest} is available` : `v${s.latest} is available, but it has no Windows installer`;
  return s.latest ? `Up to date (v${s.current})` : "";
}
export function wireAboutUpdate(root, { api, onStatus = () => {}, onInstall = () => {}, skipInitialFetch = false }) {
  const box = root.querySelector("[data-about-upd]"); if (!box) return;
  const msg = box.querySelector("[data-au-msg]"); const go = box.querySelector("[data-au-go]"); const btn = box.querySelector("[data-au-check]");
  const show = (s, { quiet = false } = {}) => {
    onStatus(s);
    const text = updateButtonText(s); go.hidden = !text; go.textContent = text;
    if (quiet && !text) return;
    msg.textContent = updateStatusLine(s); msg.classList.toggle("err", Boolean(s?.error));
  };
  go.onclick = () => onInstall();
  btn.onclick = async () => {
    btn.disabled = true; msg.classList.remove("err"); msg.textContent = "Checking…";
    try { show(await api("/api/updates?force=1&manual=1")); } catch (e) { msg.classList.add("err"); msg.textContent = e.message; }
    btn.disabled = false;
  };
  if (!skipInitialFetch) api("/api/updates").then((s) => { if (box.isConnected) show(s, { quiet: true }); }, () => {}); // cached answer only (no request unless the check is on)
}
