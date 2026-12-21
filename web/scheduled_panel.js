// v1.2.1 Scheduled Tasks / Automations stage panel.
//   left  : + New task · search · compact task list (enabled / paused dot, title, cadence + next run, Enable/Pause switch)
//   right : empty state with 6 starter template cards · editor form · task detail with Recent Runs (Open Thread)
// The pure helpers (cadenceLabel, targetLabel, draftFromTemplate, scheduleFromForm) are unit-tested in Node.

export const SCHEDULE_KINDS = Object.freeze(["once", "interval", "daily", "weekly", "cron"]);
export const KIND_LABELS = Object.freeze({ once: "Once", interval: "Interval", daily: "Daily", weekly: "Weekly", cron: "Cron" });
export const TARGETS = Object.freeze([
  ["", "Queen Bee (auto-route)"], ["/g", "/g Google Claude"], ["/o", "/o Claude Opus"], ["/a", "/a Codex Astra"], ["/f", "/f Fable"],
  ["/n", "/n Gemini Neon"], ["/q", "/q Qwen Code"], ["/c", "/c Copilot"], ["/l", "/l Local model"],
]);
export const PERMISSIONS = Object.freeze([["inherit", "Inherit"], ["readonly", "Read-Only"], ["review", "Request Review"], ["turbo", "Turbo"]]);
export const DAYS = Object.freeze(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** Fallback copy of the server's starter templates (GET /api/scheduled returns the authoritative list). */
export const STARTER_TEMPLATES = Object.freeze([
  { title: "Daily Repo Digest", prompt: "Summarize yesterday's commits, open diffs, and next priorities every morning.", schedule: { kind: "daily", timeHHMM: "09:00" } },
  { title: "Dependency & Security Check", prompt: "Audit packages and config for risky changes every week.", schedule: { kind: "weekly", dayOfWeek: 1, timeHHMM: "09:00" } },
  { title: "Nightly Test Sweep", prompt: "Run the project test suite and flag regressions every night.", schedule: { kind: "daily", timeHHMM: "23:00" } },
  { title: "PR & Branch Cleanup", prompt: "List stale branches and uncommitted work every Friday.", schedule: { kind: "weekly", dayOfWeek: 5, timeHHMM: "09:00" } },
  { title: "Docs & README Drift", prompt: "Check whether docs still match the latest code every Monday.", schedule: { kind: "weekly", dayOfWeek: 1, timeHHMM: "09:00" } },
  { title: "Quota Reset Resume", prompt: "Check live usage windows and draft the next wave plan.", schedule: { kind: "interval", everyMinutes: 240 } },
]);
const TEMPLATE_ICONS = ["📰", "🛡", "🧪", "🌿", "📚", "⏱"];

const escHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = (n) => String(n).padStart(2, "0");

/** Human-readable cadence: "Daily at 09:00", "Every 4 h", "Mondays at 09:00", "Cron 0 9 * * 1-5", "Once · <date>". */
export function cadenceLabel(s = {}) {
  if (s.kind === "interval") {
    const m = Number(s.everyMinutes) || 0;
    if (m && m % 1440 === 0) return `Every ${m / 1440} d`;
    if (m && m % 60 === 0) return `Every ${m / 60} h`;
    return `Every ${m} min`;
  }
  if (s.kind === "daily") return `Daily at ${s.timeHHMM}`;
  if (s.kind === "weekly") return `${DAY_NAMES[Number(s.dayOfWeek)] ?? "?"}s at ${s.timeHHMM}`;
  if (s.kind === "cron") return `Cron ${s.cron}`;
  if (s.kind === "once") return `Once · ${fmtWhen(Date.parse(s.runAt))}`;
  return "—";
}
export function fmtWhen(ms) {
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export const targetLabel = (t) => (TARGETS.find(([v]) => v === (t || "")) || TARGETS[0])[1];

/** Editor draft for a template (or a blank task). */
export function draftFromTemplate(tpl = null, projectId = null) {
  const s = tpl?.schedule || { kind: "daily", timeHHMM: "09:00" };
  return {
    id: null, title: tpl?.title || "", prompt: tpl?.prompt || "", target: "", projectId: projectId || "", permissionMode: "inherit", overrideSave: false,
    kind: s.kind, timeHHMM: s.timeHHMM || "09:00", dayOfWeek: s.dayOfWeek ?? 1, everyMinutes: s.everyMinutes ?? 60,
    runAt: s.runAt ? toLocalInput(Date.parse(s.runAt)) : "", cron: s.cron || "0 9 * * 1-5",
  };
}
function toLocalInput(ms) { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }
export function draftFromTask(t) {
  return { ...draftFromTemplate({ title: t.title, prompt: t.prompt, schedule: t.schedule }, t.projectId), id: t.id, target: t.target || "", permissionMode: t.permissionMode || "inherit", overrideSave: t.overrideSave === true };
}
/** Editor draft -> API schedule object. */
export function scheduleFromForm(d) {
  if (d.kind === "once") return { kind: "once", runAt: d.runAt ? new Date(d.runAt).toISOString() : "" };
  if (d.kind === "interval") return { kind: "interval", everyMinutes: Math.round(Number(d.everyMinutes)) };
  if (d.kind === "daily") return { kind: "daily", timeHHMM: d.timeHHMM };
  if (d.kind === "weekly") return { kind: "weekly", dayOfWeek: Number(d.dayOfWeek), timeHHMM: d.timeHHMM };
  return { kind: "cron", cron: String(d.cron || "").trim() };
}

const CAL_ICON = `<svg class="sched-cal" viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15" rx="2.5"/><path d="M3.5 9.5h17M8 3v4M16 3v4"/><path d="m9 14.5 2 2 4-4"/></g></svg>`;
const STATUS_TAG = { done: "ok", failed: "bad", skipped: "warn" };

/**
 * Mount the panel into `root`. deps: { api, apiDelete, toast, getProjects() -> [{id,name}], getActiveProjectId(),
 * openThread(threadId) }.
 */
export function createScheduledPanel(root, deps) {
  const esc = deps.esc || escHtml;
  const P = { tasks: [], templates: STARTER_TEMPLATES, sel: null, mode: "empty", draft: null, filter: "", busy: false, loaded: false };
  root.innerHTML = `<div class="sched">
    <aside class="sched-side">
      <div class="sched-side-head"><button class="btn primary sm" data-act="new">+ New task</button></div>
      <input class="sched-search" type="search" placeholder="Search tasks…" aria-label="Search scheduled tasks">
      <ul class="sched-list" role="listbox" aria-label="Scheduled tasks"></ul>
    </aside>
    <div class="sched-main"></div>
  </div>`;
  const list = root.querySelector(".sched-list"); const main = root.querySelector(".sched-main"); const search = root.querySelector(".sched-search");

  const selected = () => P.tasks.find((t) => t.id === P.sel) || null;
  const projectName = (id) => (deps.getProjects?.() || []).find((p) => p.id === id)?.name || "No project";

  function renderList() {
    const q = P.filter.trim().toLowerCase();
    const rows = P.tasks.filter((t) => !q || `${t.title} ${t.prompt}`.toLowerCase().includes(q));
    list.innerHTML = rows.length ? rows.map((t) => `<li class="sched-item${t.id === P.sel ? " on" : ""}" data-id="${esc(t.id)}" role="option" aria-selected="${t.id === P.sel}">
        <span class="sched-dot ${t.running ? "run" : t.enabled ? "on" : "off"}" title="${t.running ? "Running" : t.enabled ? "Enabled" : "Paused"}"></span>
        <span class="sched-item-text"><span class="sched-item-title">${esc(t.title)}${t.workflowId ? ` <span class="sched-badge ok" data-tip="Runs a saved workflow (Options › Saved Workflows)">Workflow</span>` : ""}</span>
          <span class="sched-item-sub">${esc(cadenceLabel(t.schedule))}${t.enabled && t.nextRunAt ? ` · next ${esc(fmtWhen(t.nextRunAt))}` : t.enabled ? "" : " · paused"}</span></span>
        <button class="sched-switch${t.enabled ? " on" : ""}" data-toggle="${esc(t.id)}" role="switch" aria-checked="${t.enabled}" data-tip="${t.enabled ? "Pause" : "Enable"} this task"><i></i></button>
      </li>`).join("")
      : `<li class="sched-none muted">${P.tasks.length ? "No tasks match." : P.loaded ? "No scheduled tasks yet." : "Loading…"}</li>`;
  }

  function emptyView() {
    return `<div class="sched-empty">${CAL_ICON}<h2>Schedule a task</h2><p class="muted">Hivemind can run recurring or one-shot checks automatically while open.</p>
      <div class="sched-templates">${P.templates.map((t, i) => `<button class="sched-tpl" data-tpl="${i}"><span class="sched-tpl-ico">${TEMPLATE_ICONS[i] || "🗓"}</span>
        <span class="sched-tpl-text"><b>${esc(t.title)}</b><span>${esc(t.prompt)}</span><em>${esc(cadenceLabel(t.schedule))}</em></span></button>`).join("")}</div></div>`;
  }

  function editorView() {
    const d = P.draft; const opt = (v, l, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? " selected" : ""}>${esc(l)}</option>`;
    const projects = deps.getProjects?.() || [];
    const kindInputs = {
      once: `<label>Run at<input type="datetime-local" name="runAt" value="${esc(d.runAt)}" required></label>`,
      interval: `<label>Every (minutes, 5–10080)<input type="number" name="everyMinutes" min="5" max="10080" step="1" value="${esc(d.everyMinutes)}" required></label>`,
      daily: `<label>Time<input type="time" name="timeHHMM" value="${esc(d.timeHHMM)}" required></label>`,
      weekly: `<label>Day<select name="dayOfWeek">${DAYS.map((n, i) => opt(i, n, d.dayOfWeek)).join("")}</select></label><label>Time<input type="time" name="timeHHMM" value="${esc(d.timeHHMM)}" required></label>`,
      cron: `<label>Cron (min hour dom month dow)<input name="cron" value="${esc(d.cron)}" placeholder="0 9 * * 1-5" spellcheck="false" required></label>`,
    };
    return `<form class="sched-form" autocomplete="off">
      <h2>${d.id ? "Edit task" : "New scheduled task"}</h2>
      <label>Title<input name="title" maxlength="120" value="${esc(d.title)}" placeholder="e.g. Daily Repo Digest" required></label>
      <label>Prompt<textarea name="prompt" rows="4" maxlength="8000" placeholder="What should Hivemind do each run?" required>${esc(d.prompt)}</textarea></label>
      <div class="sched-field"><span class="sched-label">Schedule</span><div class="seg sched-kinds" role="radiogroup">${SCHEDULE_KINDS.map((k) => `<button type="button" data-kind="${k}" class="${k === d.kind ? "on" : ""}" role="radio" aria-checked="${k === d.kind}">${KIND_LABELS[k]}</button>`).join("")}</div></div>
      <div class="sched-row">${kindInputs[d.kind]}</div>
      <div class="sched-row">
        <label>Target model<select name="target">${TARGETS.map(([v, l]) => opt(v, l, d.target)).join("")}</select></label>
        <label>Project<select name="projectId">${opt("", "No project", d.projectId)}${projects.map((p) => opt(p.id, p.name, d.projectId)).join("")}</select></label>
      </div>
      <label class="sched-check" data-tip="Off by default: a run targeting a provider set to SAVE is skipped. Tick to let THIS task use it anyway."><input type="checkbox" name="overrideSave"${d.overrideSave ? " checked" : ""}> Allow SAVE override <span class="muted">(only for a specific target model)</span></label>
      <div class="sched-field"><span class="sched-label">Permissions</span><div class="seg sched-perms" role="radiogroup">${PERMISSIONS.map(([v, l]) => `<button type="button" data-perm="${v}" class="${v === d.permissionMode ? "on" : ""}" role="radio" aria-checked="${v === d.permissionMode}">${l}</button>`).join("")}</div></div>
      <p class="sched-note muted">Runs go through Queen Bee like a typed message: protocol (Wind Down / End Now), SAVE locks and every safety guard still apply. A run is skipped while its previous plan still waits for review.</p>
      <div class="sched-actions"><button type="button" class="btn" data-act="cancel">Cancel</button><button type="submit" class="btn primary"${P.busy ? " disabled" : ""}>${d.id ? "Save changes" : "Save task"}</button></div>
    </form>`;
  }

  function detailView(t) {
    const hist = [...(t.history || [])].reverse();
    return `<div class="sched-detail">
      <div class="sched-detail-head"><span class="sched-dot ${t.running ? "run" : t.enabled ? "on" : "off"}"></span><h2>${esc(t.title)}</h2>
        <span class="sched-badge ${t.enabled ? "ok" : ""}">${t.running ? "Running" : t.enabled ? "Enabled" : "Paused"}</span></div>
      <div class="sched-actions left">
        <button class="btn sm ${t.enabled ? "pause" : "go"}" data-act="toggle">${t.enabled ? "Pause" : "Enable"}</button>
        <button class="btn sm" data-act="run"${t.running ? " disabled" : ""}>▶ Run Now</button>
        <button class="btn sm" data-act="edit"${t.running ? " disabled" : ""}>Edit</button>
        <button class="btn sm danger" data-act="delete"${t.running ? " disabled" : ""}>Delete</button>
      </div>
      <dl class="sched-meta">
        <dt>Cadence</dt><dd>${esc(cadenceLabel(t.schedule))}</dd>
        <dt>Next run</dt><dd>${t.enabled && t.nextRunAt ? esc(fmtWhen(t.nextRunAt)) : "—"}</dd>
        <dt>Target</dt><dd>${esc(targetLabel(t.target))}${t.target && t.overrideSave ? " · SAVE override" : ""}</dd>
        <dt>Project</dt><dd>${esc(t.projectId ? projectName(t.projectId) : "No project")}</dd>
        <dt>Permissions</dt><dd>${esc((PERMISSIONS.find(([v]) => v === t.permissionMode) || PERMISSIONS[0])[1])}</dd>
        <dt>Runs</dt><dd>${Number(t.runCount) || 0}${t.lastError ? ` · <span class="sched-err">${esc(t.lastError)}</span>` : ""}</dd>
      </dl>
      <div class="sched-prompt"><span class="sched-label">Prompt</span><pre>${esc(t.prompt)}</pre></div>
      <div class="sched-label">Recent runs</div>
      <ul class="sched-hist">${hist.length ? hist.map((h) => `<li><span class="sched-badge ${STATUS_TAG[h.status] || ""}">${esc(h.status)}</span><span>${esc(fmtWhen(h.at))}</span>
        <span class="muted sched-hist-reason">${esc(h.reason || "")}</span>${h.threadId ? `<button class="btn sm ghost" data-open="${esc(h.threadId)}">Open Thread</button>` : ""}</li>`).join("") : `<li class="muted">No runs yet.</li>`}</ul>
    </div>`;
  }

  function renderMain() {
    const t = selected();
    if (P.mode === "edit" && P.draft) main.innerHTML = editorView();
    else if (P.mode === "detail" && t) main.innerHTML = detailView(t);
    else { P.mode = "empty"; main.innerHTML = emptyView(); }
  }
  const render = () => { renderList(); renderMain(); };

  // Read the live form back into the draft (so switching schedule kind keeps typed values).
  function syncDraft() {
    const f = main.querySelector(".sched-form"); if (!f || !P.draft) return;
    for (const el of f.elements) if (el.name) P.draft[el.name] = el.type === "checkbox" ? el.checked : el.value;
  }

  async function refresh() {
    try {
      const r = await deps.api("/api/scheduled");
      P.tasks = Array.isArray(r?.tasks) ? r.tasks : [];
      if (Array.isArray(r?.templates) && r.templates.length) P.templates = r.templates;
      P.loaded = true;
      if (P.sel && !selected()) { P.sel = null; if (P.mode === "detail") P.mode = "empty"; }
      renderList();
      if (P.mode !== "edit") renderMain(); // never clobber a half-typed form
    } catch (e) { P.loaded = true; renderList(); deps.toast?.(`Scheduled tasks: ${e.message}`, { error: true }); }
  }
  const act = async (fn, okText) => {
    if (P.busy) return; P.busy = true;
    try { await fn(); if (okText) deps.toast?.(okText, { ms: 1800 }); await refresh(); } catch (e) { deps.toast?.(e.message, { error: true }); } finally { P.busy = false; }
  };
  const openEditor = (draft) => { P.draft = draft; P.mode = "edit"; renderMain(); main.querySelector("[name=title]")?.focus(); };

  root.addEventListener("click", (e) => {
    const b = e.target.closest("button, li.sched-item"); if (!b || !root.contains(b)) return;
    if (b.dataset.toggle) { e.stopPropagation(); const t = P.tasks.find((x) => x.id === b.dataset.toggle); if (t) act(() => deps.api(`/api/scheduled/${t.id}`, { enabled: !t.enabled }), t.enabled ? "Task paused" : "Task enabled"); return; }
    if (b.matches("li.sched-item")) { P.sel = b.dataset.id; P.mode = "detail"; render(); return; }
    if (b.dataset.tpl !== undefined) return openEditor(draftFromTemplate(P.templates[Number(b.dataset.tpl)], deps.getActiveProjectId?.()));
    if (b.dataset.kind) { syncDraft(); P.draft.kind = b.dataset.kind; renderMain(); return; }
    if (b.dataset.perm) { syncDraft(); P.draft.permissionMode = b.dataset.perm; renderMain(); return; }
    if (b.dataset.open) return deps.openThread?.(b.dataset.open);
    const t = selected();
    switch (b.dataset.act) {
      case "new": P.sel = null; return openEditor(draftFromTemplate(null, deps.getActiveProjectId?.()));
      case "cancel": P.draft = null; P.mode = P.sel ? "detail" : "empty"; return render();
      case "toggle": return t && act(() => deps.api(`/api/scheduled/${t.id}`, { enabled: !t.enabled }), t.enabled ? "Task paused" : "Task enabled");
      case "run": return t && act(() => deps.api(`/api/scheduled/${t.id}/run`, {}), "Run started");
      case "edit": return t && openEditor(draftFromTask(t));
      case "delete":
        if (!t) return undefined;
        Promise.resolve(deps.confirmBox
          ? deps.confirmBox({ title: "Delete scheduled task?", text: `Delete scheduled task “${t.title}”?`, ok: "Delete", danger: true })
          : false).then((ok) => {
          if (ok) act(async () => { await deps.apiDelete(`/api/scheduled/${t.id}`); P.sel = null; P.mode = "empty"; }, "Task deleted");
        });
        return undefined;
      default: return undefined;
    }
  });
  main.addEventListener("submit", (e) => {
    e.preventDefault(); syncDraft();
    const d = P.draft;
    const body = { title: d.title, prompt: d.prompt, schedule: scheduleFromForm(d), target: d.target, projectId: d.projectId || null, permissionMode: d.permissionMode, overrideSave: d.overrideSave === true };
    act(async () => {
      const saved = d.id ? await deps.api(`/api/scheduled/${d.id}`, body) : await deps.api("/api/scheduled", { ...body, enabled: true });
      P.sel = saved.id; P.draft = null; P.mode = "detail";
    }, d.id ? "Task saved" : "Task scheduled");
  });
  search.addEventListener("input", () => { P.filter = search.value; renderList(); });

  render();
  return { refresh, show: () => refresh(), state: P };
}
