// v1.3.18 First-Time Launch / Quick Setup (Concept 2: Split-Screen Welcome).
// One in-app full-window DOM overlay inside the unified WebView2 host surface: no new OS window, no popup HWND, no
// transparency, no backdrop-filter / will-change. airspace.js lists .fls-root as a modal, so a live native Browser
// page steps aside while it is open.
// Left rail: welcome + 3-step checklist + the one-click "Use Smart Default" card (a live summary of what the server's
// rankings chart picked for the tools detected on THIS PC). Right pane: 1. AI Tools (live detection + Re-scan),
// 2. Queen & Worker order (Queen picker + drag / up-down priority), 3. Preferences (theme, protocol, Browser Import).
// The server rebuilds every plan from its own live detection (POST /api/onboarding/apply): missing tools stay on SAVE.

export const SETUP_STEPS = Object.freeze([
  Object.freeze({ id: "tools", label: "AI Tools" }),
  Object.freeze({ id: "queen", label: "Queen & Workers" }),
  Object.freeze({ id: "prefs", label: "Preferences" }),
]);

/** Open the wizard automatically? Only while settings.onboarding.completed is explicitly false (fresh installs). */
export function shouldAutoOpenSetup({ settings, search = "", skip = false, popout = false } = {}) {
  if (skip || popout) return false;
  if (!settings || !settings.onboarding || settings.onboarding.completed !== false) return false;
  const q = new URLSearchParams(String(search || "").replace(/^\?/, ""));
  if (q.get("nosetup") === "1" || q.get("demo") === "1") return false;
  return true;
}

/** Move list[from] to index `to` (clamped). Returns a new array. */
export function moveItem(list, from, to) {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const [x] = out.splice(from, 1);
  out.splice(Math.max(0, Math.min(to, out.length)), 0, x);
  return out;
}

const STATUS_BADGE = Object.freeze({ detected: ["Detected", "ok"], signin: ["Needs sign-in", "warn"], missing: ["Not found", "off"] });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The request body the Finish button sends (pure, unit-tested). */
export function finishBody({ queen, workers, theme, protocol, permissionMode } = {}) {
  return {
    mode: "custom",
    queen: queen || null,
    workers: [...(workers || [])],
    theme: theme === "light" ? "light" : "dark",
    protocol: protocol === "full_tilt" ? "full_tilt" : "normal",
    ...(permissionMode && ["readonly", "review", "turbo"].includes(permissionMode) ? { permissionMode } : {}),
  };
}

/** Static markup for the overlay shell (pure, unit-tested). */
export function setupShellHtml() {
  return `<div class="fls-root" role="dialog" aria-modal="true" aria-labelledby="flsTitle" data-first-setup>
  <aside class="fls-rail">
    <div class="fls-logo" aria-hidden="true"><svg viewBox="0 0 48 48" width="44" height="44"><path d="M24 3 42 13.5v21L24 45 6 34.5v-21z" fill="none" stroke="currentColor" stroke-width="2.4"/><ellipse cx="24" cy="26" rx="7" ry="9" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M17 24h14M17 29h14M20 14l2 4M28 14l-2 4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></div>
    <h1 id="flsTitle">Welcome to<br>Hivemind Desktop</h1>
    <p class="fls-sub">Let's set up your AI workspace.</p>
    <ol class="fls-steps">${SETUP_STEPS.map((s, i) => `<li><button type="button" class="fls-step" data-fls-step="${s.id}"><span class="fls-num">${i + 1}</span><span>${esc(s.label)}</span></button></li>`).join("")}</ol>
    <div class="fls-smart" data-fls-smart>
      <h2>Quick Start: Smart Default</h2>
      <p class="fls-smart-lead">Picked from the AI Model Rankings for the tools found on this PC.</p>
      <ul class="fls-smart-sum" data-fls-summary><li>Scanning…</li></ul>
      <button type="button" class="fls-primary" data-fls-smart-apply>Use Smart Default</button>
    </div>
  </aside>
  <section class="fls-main">
    <div class="fls-body" data-fls-body></div>
    <footer class="fls-foot">
      <button type="button" class="btn" data-fls-skip>Skip</button>
      <span class="fls-foot-gap"></span>
      <button type="button" class="btn" data-fls-back>Back</button>
      <button type="button" class="fls-primary" data-fls-next>Continue</button>
    </footer>
  </section>
</div>`;
}

/**
 * createFirstLaunchSetup({ api, toast, onApplied, onBrowserImport, cliIcon }) -> { open(opts), close(), isOpen }.
 * onApplied(result): called after the server saved the plan (result = { settings, order, priorities, protocol, mode }).
 */
export function createFirstLaunchSetup({ api, toast = () => {}, onApplied = () => {}, onBrowserImport = null, cliIcon = null, doc = document } = {}) {
  let root = null; let step = "tools"; let data = null; let busy = false; let scanError = null; let permTouched = false;
  let pick = { queen: null, workers: [], theme: "dark", protocol: "normal", permissionMode: "review" };
  const q = (sel) => root?.querySelector(sel);
  const name = (id) => data?.names?.[id] || id;
  const icon = (id) => (typeof cliIcon === "function" ? cliIcon(id) : "");

  async function load(refresh = false) {
    scanError = null;
    try {
      data = await api(`/api/onboarding${refresh ? "?refresh=1" : ""}`);
      const r = data.recommendation;
      // A Re-scan re-runs the rankings for the new tool list; theme / protocol choices are kept.
      pick = { ...pick, queen: r.queen, workers: [...r.workers], ...(refresh ? {} : { theme: data.theme === "light" ? "light" : "dark" }) };
    } catch (e) {
      data = null;
      scanError = String(e?.message || e || "Scan failed");
      toast(`Could not scan AI tools: ${scanError}`, { ms: 4000 });
    }
    render();
  }

  function renderSummary() {
    const ul = q("[data-fls-summary]"); if (!ul) return;
    const lines = data?.recommendation?.summary || [scanError ? `Scan failed: ${scanError}` : "Scan unavailable - try Re-scan"];
    ul.innerHTML = lines.map((l) => `<li>${esc(l)}</li>`).join("");
  }

  function toolsHtml() {
    if (!data && scanError) {
      return `<div class="fls-head"><div><h2>Could not scan AI tools</h2><p class="fls-note">${esc(scanError)}</p></div>
        <button type="button" class="btn primary" data-fls-rescan>↻ Retry Scan</button></div>
        <p class="fls-note">You can retry the scan now or click <b>Skip</b> to configure your CLI paths manually in Settings › CLI Paths.</p>`;
    }
    if (!data) return `<h2>Detected AI Tools</h2><p class="fls-note">Scanning this PC for AI CLIs and local model servers…</p>`;
    const r = data.recommendation; const st = r.statuses; const ids = Object.keys(st);
    const sorted = [...ids].sort((a, b) => (st[a] === "missing") - (st[b] === "missing"));
    return `<div class="fls-head"><div><h2>Detected AI Tools</h2><p class="fls-note">${r.detected.length} ready · ${r.installed.length - r.detected.length} need sign-in · ${r.missing.length} not found</p></div>
      <button type="button" class="btn" data-fls-rescan>↻ Re-scan</button></div>
      <div class="fls-cards">${sorted.map((id) => { const [label, cls] = STATUS_BADGE[st[id]]; return `<div class="fls-card ${cls}" data-fls-tool="${esc(id)}"><div class="fls-card-top">${icon(id)}<b>${esc(name(id))}</b></div><span class="fls-tier">${esc(data.tiers?.[id] || "")}</span><span class="fls-badge ${cls}">${label}</span></div>`; }).join("")}</div>
      ${r.guidance ? `<p class="fls-note fls-guidance" data-fls-guidance>${esc(r.guidance)}</p>` : ""}
      <p class="fls-note">Tools that need a sign-in stay ready in the list; sign in from the model cards later. Missing tools are parked on SAVE so Hivemind never routes to them.</p>`;
  }

  function queenHtml() {
    if (!data) return toolsHtml();
    const r = data.recommendation; const st = r.statuses;
    if (r.empty) return `<h2>Your Queen Bee</h2><p class="fls-note fls-guidance">${esc(r.guidance)}</p>`;
    const choices = (data.queenCapable || []).filter((id) => st[id] && st[id] !== "missing");
    const auto = pick.queen === r.queen;
    const missing = Object.keys(st).filter((id) => st[id] === "missing" && id !== "fable");
    return `<h2>Your Queen Bee</h2>
      <div class="fls-queen"><span class="fls-crown" aria-hidden="true">👑</span><div class="fls-queen-info"><b data-fls-queen-name>${esc(name(pick.queen))}</b>${auto ? `<span class="fls-chip">Auto-selected</span>` : `<span class="fls-chip alt">Your choice</span>`}<small>${esc(auto ? r.queenReason : "Overrides the rankings pick")}</small></div>
        <label class="fls-select">Change<select data-fls-queen>${choices.map((id) => `<option value="${esc(id)}"${id === pick.queen ? " selected" : ""}>${esc(name(id))}${st[id] === "signin" ? " (needs sign-in)" : ""}</option>`).join("")}</select></label></div>
      <h2>Worker Priority Order</h2>
      <ol class="fls-workers" data-fls-workers>${pick.workers.map((id, i) => `<li class="fls-worker" draggable="true" data-fls-worker="${esc(id)}"><span class="fls-grip" aria-hidden="true">⋮⋮</span><b>#${i + 1}</b><span class="fls-wname">${esc(name(id))}</span><span class="fls-badge ${st[id] === "detected" ? "ok" : "warn"}">${st[id] === "detected" ? "Active" : "Needs sign-in"}</span><span class="fls-move"><button type="button" class="btn sm" data-fls-up="${i}" aria-label="Move up"${i === 0 ? " disabled" : ""}>▲</button><button type="button" class="btn sm" data-fls-down="${i}" aria-label="Move down"${i === pick.workers.length - 1 ? " disabled" : ""}>▼</button></span></li>`).join("")}
      ${missing.map((id) => `<li class="fls-worker off" data-fls-missing="${esc(id)}"><span class="fls-grip" aria-hidden="true"></span><b>—</b><span class="fls-wname">${esc(name(id))}</span><span class="fls-muted">Not installed · SAVE</span></li>`).join("")}</ol>`;
  }

  function prefsHtml() {
    const seg = (key, opts, pickKey = key) => `<div class="fls-seg" role="group">${opts.map(([v, l]) => `<button type="button" data-fls-${key}="${v}" aria-pressed="${pick[pickKey] === v}" class="${pick[pickKey] === v ? "on" : ""}">${l}</button>`).join("")}</div>`;
    return `<h2>Preferences</h2>
      <div class="fls-pref"><div><b>Theme</b><small>You can fine-tune palettes later in Options › Appearance.</small></div>${seg("theme", [["dark", "Dark"], ["light", "Light"]])}</div>
      <div class="fls-pref"><div><b>Starting Protocol</b><small>Normal runs one worker at a time; Full Tilt runs workers in parallel.</small></div>${seg("protocol", [["normal", "Normal"], ["full_tilt", "Full Tilt"]])}</div>
      <div class="fls-pref"><div><b>Default Permission Mode</b><small>Read-Only blocks edits; Request Review asks before running edits; Turbo lets workers edit automatically.</small></div>${seg("perm", [["readonly", "Read-Only"], ["review", "Request Review"], ["turbo", "Turbo"]], "permissionMode")}</div>
      ${onBrowserImport ? `<div class="fls-pref"><div><b>Browser data</b><small>Optional: bring bookmarks and history in from Chrome, Edge, Firefox and more.</small></div><button type="button" class="btn" data-fls-browser-import>Import browser data…</button></div>` : ""}`;
  }

  function render() {
    if (!root) return;
    renderSummary();
    root.querySelectorAll("[data-fls-step]").forEach((b, i) => {
      const cur = SETUP_STEPS.findIndex((s) => s.id === step);
      b.classList.toggle("on", b.dataset.flsStep === step); b.classList.toggle("done", i < cur);
      if (b.dataset.flsStep === step) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current");
    });
    const body = q("[data-fls-body]");
    body.innerHTML = step === "tools" ? toolsHtml() : step === "queen" ? queenHtml() : prefsHtml();
    const last = step === "prefs";
    const next = q("[data-fls-next]");
    next.textContent = last ? "Finish & Launch Hivemind" : "Continue";
    next.toggleAttribute("data-fls-finish", last);
    q("[data-fls-back]").hidden = step === "tools";
    root.querySelectorAll("[data-fls-smart-apply], [data-fls-next]").forEach((b) => { b.disabled = busy; });
  }

  async function submit(body, okText) {
    if (busy) return; busy = true; render();
    try {
      const out = await api("/api/onboarding/apply", body);
      close();
      toast(okText, { ms: 2600 });
      onApplied(out);
    } catch (e) {
      toast(`Setup was not saved: ${e?.message || e}`, { ms: 4500 });
    } finally { busy = false; render(); }
  }

  function go(delta) {
    const i = SETUP_STEPS.findIndex((s) => s.id === step);
    step = SETUP_STEPS[Math.max(0, Math.min(SETUP_STEPS.length - 1, i + delta))].id; render();
  }

  function wire() {
    let dragFrom = -1;
    root.addEventListener("click", (e) => {
      const t = e.target.closest("button"); if (!t || t.disabled) return;
      if (t.dataset.flsStep) { step = t.dataset.flsStep; render(); return; }
      if (t.hasAttribute("data-fls-rescan")) { t.disabled = true; t.textContent = "Scanning…"; load(true); return; }
      if (t.hasAttribute("data-fls-smart-apply")) { submit({ mode: "smart" }, "Smart Default applied - welcome to Hivemind!"); return; }
      if (t.hasAttribute("data-fls-skip")) { submit({ mode: "skip" }, "Setup skipped - run it any time from Options › General."); return; }
      if (t.hasAttribute("data-fls-back")) { go(-1); return; }
      if (t.hasAttribute("data-fls-finish")) {
        const body = finishBody(pick);
        if (data?.onboarding?.completed && !permTouched) delete body.permissionMode;
        submit(body, "Hivemind is ready!");
        return;
      }
      if (t.hasAttribute("data-fls-next")) { go(1); return; }
      if (t.dataset.flsUp != null) { const i = Number(t.dataset.flsUp); pick.workers = moveItem(pick.workers, i, i - 1); render(); return; }
      if (t.dataset.flsDown != null) { const i = Number(t.dataset.flsDown); pick.workers = moveItem(pick.workers, i, i + 1); render(); return; }
      if (t.dataset.flsTheme) { pick.theme = t.dataset.flsTheme; render(); return; }
      if (t.dataset.flsProtocol) { pick.protocol = t.dataset.flsProtocol; render(); return; }
      if (t.dataset.flsPerm) { pick.permissionMode = t.dataset.flsPerm; permTouched = true; render(); return; }
      if (t.hasAttribute("data-fls-browser-import")) { onBrowserImport?.(); }
    });
    root.addEventListener("change", (e) => {
      if (e.target.matches("[data-fls-queen]")) { pick.queen = e.target.value; render(); }
    });
    root.addEventListener("dragstart", (e) => {
      const li = e.target.closest?.("[data-fls-worker]"); if (!li) return;
      dragFrom = pick.workers.indexOf(li.dataset.flsWorker);
      try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", li.dataset.flsWorker); } catch { /* ignore */ }
    });
    root.addEventListener("dragover", (e) => { if (dragFrom >= 0 && e.target.closest?.("[data-fls-worker]")) e.preventDefault(); });
    root.addEventListener("drop", (e) => {
      const li = e.target.closest?.("[data-fls-worker]"); if (!li || dragFrom < 0) return;
      e.preventDefault();
      pick.workers = moveItem(pick.workers, dragFrom, pick.workers.indexOf(li.dataset.flsWorker)); dragFrom = -1; render();
    });
    root.addEventListener("dragend", () => { dragFrom = -1; });
  }

  function open({ at = "tools" } = {}) {
    if (!root) {
      const host = doc.createElement("div"); host.innerHTML = setupShellHtml();
      root = host.firstElementChild; doc.body.appendChild(root); wire();
    }
    step = SETUP_STEPS.some((s) => s.id === at) ? at : "tools"; data = null; permTouched = false; render();
    load(false);
    q("[data-fls-next]")?.focus();
  }
  function close() { root?.remove(); root = null; }
  return { open, close, get isOpen() { return Boolean(root); } };
}
