// v1.2.24: Dockable `planned.md` Checklist & Editor panel.
// Shows the active project's waves & checkbox items live, lets the user tick/untick any item in 1 click, append a
// new task to a wave (or a new wave), or edit raw markdown directly with atomic saves.

/** Pure helper: summary counts across all parsed waves. */
export function summarizePlan(data) {
  const waves = Array.isArray(data?.waves) ? data.waves : [];
  let done = 0; let total = 0;
  for (const w of waves) { done += Number(w?.done) || 0; total += Number(w?.total) || 0; }
  const open = Math.max(0, total - done);
  return { waves: waves.length, done, total, open, pct: total ? Math.round((done / total) * 100) : 0 };
}

export function createPlanPanel(root, { api, getProjectId, onData = () => {}, toast = () => {}, esc }) {
  let state = { exists: false, projectId: null, projectName: null, waves: [], current: null, raw: "" };
  let mode = "list"; // "list" | "raw"
  let dirtyRaw = "";
  let saving = false;
  const collapsed = new Set();

  function render() {
    if (!root) return;
    const sum = summarizePlan(state);
    const hasProject = Boolean(state.projectId || getProjectId?.());
    const projName = state.projectName || (hasProject ? "Active project" : "No project selected");

    const head = `
      <div class="plan-bar">
        <div class="plan-title">
          <span class="plan-file">planned.md</span>
          <span class="plan-proj">${esc(projName)}</span>
          ${sum.total ? `<span class="plan-pill">${sum.done}/${sum.total} (${sum.pct}%)</span>` : ""}
        </div>
        <div class="plan-acts">
          <div class="plan-seg" role="tablist">
            <button type="button" class="btn sm${mode === "list" ? " primary" : " ghost"}" data-plan-mode="list">Checklist</button>
            <button type="button" class="btn sm${mode === "raw" ? " primary" : " ghost"}" data-plan-mode="raw">Markdown</button>
          </div>
          <button type="button" class="btn sm ghost" data-plan-refresh data-tip="Reload planned.md from disk">Refresh</button>
        </div>
      </div>`;

    if (!hasProject) {
      root.innerHTML = `<div class="plan-wrap">${head}<div class="plan-empty">Select or create a project in <b>Projects &amp; Threads</b> to view its <code>planned.md</code>.</div></div>`;
      return;
    }

    if (mode === "raw") {
      root.innerHTML = `
        <div class="plan-wrap">
          ${head}
          <div class="plan-raw-wrap">
            <textarea class="plan-ta" id="planRawTa" spellcheck="false" placeholder="## Wave 1\n- [ ] First task">${esc(dirtyRaw)}</textarea>
            <div class="plan-raw-foot">
              <span class="muted">Saves atomically to this project's planned.md (.bak backup written first).</span>
              <div class="plan-raw-btns">
                <button type="button" class="btn sm ghost" data-plan-cancel>Cancel</button>
                <button type="button" class="btn sm primary" data-plan-save ${saving ? "disabled" : ""}>${saving ? "Saving…" : "Save planned.md"}</button>
              </div>
            </div>
          </div>
        </div>`;
      return;
    }

    if (!state.exists && !state.waves.length) {
      root.innerHTML = `
        <div class="plan-wrap">
          ${head}
          <div class="plan-empty">
            <p>This project doesn't have a <code>planned.md</code> yet.</p>
            <button type="button" class="btn primary" data-plan-create>Create planned.md</button>
          </div>
        </div>`;
      return;
    }

    const activeTitle = state.current?.title || "";
    const waveOpts = state.waves.map((w) => `<option value="${esc(w.title)}">${esc(w.title)}</option>`).join("");
    const addBar = `
      <form class="plan-add" data-plan-add-form>
        <input type="text" class="plan-add-wave" name="wave" list="planWaveList" placeholder="Wave (optional — defaults to latest)" value="${esc(activeTitle)}">
        <datalist id="planWaveList">${waveOpts}</datalist>
        <input type="text" class="plan-add-text" name="text" placeholder="Add a new checklist item and press Enter…" maxlength="400" required>
        <button type="submit" class="btn sm primary">Add</button>
      </form>`;

    const body = state.waves.length
      ? state.waves.map((w) => {
          const complete = w.total > 0 && w.done >= w.total;
          const isCurrent = activeTitle && w.title === activeTitle && !complete;
          const isCollapsed = collapsed.has(w.title) || (complete && !collapsed.has(`!${w.title}`));
          const pct = w.total ? Math.round((w.done / w.total) * 100) : 0;
          const badge = complete
            ? `<span class="plan-w-badge done">✓ Done</span>`
            : isCurrent
              ? `<span class="plan-w-badge active">Active</span>`
              : "";
          const rows = (w.items || []).map((it) => `
            <label class="plan-item${it.done ? " is-done" : ""}">
              <input type="checkbox" data-plan-line="${it.line}" ${it.done ? "checked" : ""}>
              <span class="plan-item-txt">${esc(it.text)}</span>
            </label>`).join("");
          return `
            <section class="plan-wave${isCurrent ? " is-active" : ""}${complete ? " is-complete" : ""}${isCollapsed ? " is-collapsed" : ""}" data-plan-wave="${esc(w.title)}">
              <button type="button" class="plan-w-head" data-plan-toggle-wave="${esc(w.title)}">
                <span class="plan-w-chev">${isCollapsed ? "▸" : "▾"}</span>
                <span class="plan-w-name">${esc(w.title)}</span>
                ${badge}
                <span class="plan-w-count">${w.done}/${w.total}</span>
              </button>
              <div class="plan-w-bar"><i style="width:${pct}%"></i></div>
              <div class="plan-w-items">${rows}</div>
            </section>`;
        }).join("")
      : `<div class="plan-empty"><p>No checklist items found in <code>planned.md</code> yet. Add one above or switch to <b>Markdown</b>.</p></div>`;

    root.innerHTML = `<div class="plan-wrap">${head}${addBar}<div class="plan-list">${body}</div></div>`;
  }

  function applyData(next) {
    state = next && typeof next === "object"
      ? { exists: Boolean(next.exists), projectId: next.projectId || null, projectName: next.projectName || null, waves: Array.isArray(next.waves) ? next.waves : [], current: next.current || null, raw: String(next.raw || "") }
      : { exists: false, projectId: null, projectName: null, waves: [], current: null, raw: "" };
    if (mode !== "raw") dirtyRaw = state.raw;
    render();
  }

  async function refresh() {
    try {
      const pid = getProjectId?.() || "";
      const next = await api(`/api/planned?projectId=${encodeURIComponent(pid)}`);
      applyData(next);
      onData(state);
    } catch (e) {
      toast(`Could not load planned.md: ${e.message}`, { error: true });
    }
  }

  if (root) {
    root.addEventListener("click", async (e) => {
      const mBtn = e.target.closest("[data-plan-mode]");
      if (mBtn) {
        const nextMode = mBtn.dataset.planMode;
        if (nextMode !== mode) {
          mode = nextMode;
          if (mode === "raw") dirtyRaw = state.raw;
          render();
        }
        return;
      }
      if (e.target.closest("[data-plan-refresh]")) { await refresh(); return; }
      const wHead = e.target.closest("[data-plan-toggle-wave]");
      if (wHead) {
        const title = wHead.dataset.planToggleWave;
        const wave = state.waves.find((w) => w.title === title);
        const complete = Boolean(wave && wave.total > 0 && wave.done >= wave.total);
        if (complete) {
          if (collapsed.has(`!${title}`)) collapsed.delete(`!${title}`);
          else collapsed.add(`!${title}`);
        } else {
          if (collapsed.has(title)) collapsed.delete(title);
          else collapsed.add(title);
        }
        render();
        return;
      }
      if (e.target.closest("[data-plan-create]")) {
        const starter = `## Wave 1 — Next Up\n- [ ] First task\n`;
        try {
          const r = await api("/api/planned/save", { projectId: getProjectId?.(), content: starter });
          applyData(r); onData(state);
          toast("Created planned.md", { ms: 2000 });
        } catch (err) { toast(err.message, { error: true }); }
        return;
      }
      if (e.target.closest("[data-plan-cancel]")) {
        mode = "list"; dirtyRaw = state.raw; render(); return;
      }
      if (e.target.closest("[data-plan-save]")) {
        const ta = root.querySelector("#planRawTa");
        const content = ta ? ta.value : dirtyRaw;
        saving = true; render();
        try {
          const r = await api("/api/planned/save", { projectId: getProjectId?.(), content });
          saving = false; mode = "list";
          applyData(r); onData(state);
          toast("Saved planned.md", { ms: 1800 });
        } catch (err) {
          saving = false; render();
          toast(err.message, { error: true });
        }
      }
    });

    root.addEventListener("change", async (e) => {
      const cb = e.target.closest("input[type='checkbox'][data-plan-line]");
      if (!cb) return;
      const line = Number(cb.dataset.planLine);
      const done = cb.checked;
      cb.disabled = true;
      try {
        const r = await api("/api/planned/toggle", { projectId: getProjectId?.(), line, done });
        applyData(r); onData(state);
      } catch (err) {
        cb.checked = !done; cb.disabled = false;
        toast(err.message, { error: true });
      }
    });

    root.addEventListener("input", (e) => {
      if (e.target?.id === "planRawTa") dirtyRaw = e.target.value;
    });

    root.addEventListener("keydown", (e) => {
      if (e.target?.id === "planRawTa" && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        root.querySelector("[data-plan-save]")?.click();
      }
    });

    root.addEventListener("submit", async (e) => {
      const form = e.target.closest("[data-plan-add-form]");
      if (!form) return;
      e.preventDefault();
      const waveTitle = String(form.elements.wave?.value || "").trim();
      const text = String(form.elements.text?.value || "").trim();
      if (!text) return;
      try {
        const r = await api("/api/planned/add", { projectId: getProjectId?.(), waveTitle, text });
        applyData(r); onData(state);
        const inp = root.querySelector(".plan-add-text");
        if (inp) { inp.value = ""; inp.focus(); }
      } catch (err) { toast(err.message, { error: true }); }
    });
  }

  return { render: applyData, refresh, getState: () => state };
}
