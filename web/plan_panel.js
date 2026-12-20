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

export function createPlanPanel(root, { api, getProjectId, onData = () => {}, toast = () => {}, confirmBox = null, esc }) {
  let state = { exists: false, projectId: null, projectName: null, waves: [], current: null, raw: "" };
  let mode = "list"; // "list" | "raw"
  let dirtyRaw = "";
  // v1.2.26 audit: the raw text + project the Markdown editor was opened on. Save sends both, so the server refuses
  // (409) to write into a different project or over changes a bee made to planned.md since the editor was opened.
  let rawBase = "";
  let rawProjectId = null;
  let saving = false;
  // v1.2.26 audit R2: a Save that hit 409 (a bee edited planned.md meanwhile). The editor stays open with the user's
  // text and shows an inline notice: "Reload latest" (discard mine) or "Overwrite with mine". Before, the 409 was only
  // a toast and the next Save just 409'd again - there was no way out short of copying the text by hand.
  let conflict = null;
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
            ${conflict ? `<div class="plan-conflict" role="alert" data-plan-conflict>
              <span><b>planned.md changed on disk</b> while you were editing (a bee updated it). Your text is kept below.</span>
              <span class="plan-conflict-btns">
                <button type="button" class="btn sm primary" data-plan-reload ${saving ? "disabled" : ""}>Reload latest</button>
                <button type="button" class="btn sm danger" data-plan-overwrite ${saving ? "disabled" : ""}>Overwrite with mine</button>
              </span>
            </div>` : ""}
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

  const parkedDrafts = new Map(); // v2.2.1 (CTX-02): projectId -> { raw, base } parked across project switches
  function enterRaw() {
    mode = "raw";
    const parked = state.projectId ? parkedDrafts.get(state.projectId) : null;
    if (parked && state.projectId) parkedDrafts.delete(state.projectId);
    dirtyRaw = parked ? parked.raw : state.raw;
    rawBase = parked ? parked.base : state.raw;
    rawProjectId = state.projectId;
    conflict = null;
  }
  function isRawDirty() { return mode === "raw" && dirtyRaw !== rawBase; }
  async function confirmLeaveRaw(targetLabel = "switch to Checklist") {
    if (!isRawDirty()) return true;
    if (typeof confirmBox !== "function") return true;
    return Boolean(await confirmBox({
      title: "Discard unsaved edits?",
      text: `Your edits to planned.md have not been saved yet. Discard them and ${targetLabel}?`,
      ok: "Discard",
      danger: true,
    }));
  }

  function applyData(next, { saved = false, savedProjectId = null } = {}) {
    const prevProject = state.projectId;
    if (saved) {
      const donePid = savedProjectId || rawProjectId || state.projectId;
      if (donePid) parkedDrafts.delete(donePid);
    }
    state = next && typeof next === "object"
      ? { exists: Boolean(next.exists), projectId: next.projectId || null, projectName: next.projectName || null, waves: Array.isArray(next.waves) ? next.waves : [], current: next.current || null, raw: String(next.raw || "") }
      : { exists: false, projectId: null, projectName: null, waves: [], current: null, raw: "" };
    if (mode === "raw" && !saved) {
      // v1.2.26 / v2.2.1 (CTX-02): another project was selected while editing — park the old project's unsaved draft
      // under its own projectId (never write project A's text into project B, and restore if the user switches back).
      if (state.projectId !== rawProjectId || state.projectId !== prevProject) {
        if (rawProjectId && dirtyRaw !== rawBase) parkedDrafts.set(rawProjectId, { raw: dirtyRaw, base: rawBase });
        const restored = state.projectId ? parkedDrafts.get(state.projectId) : null;
        if (restored) { parkedDrafts.delete(state.projectId); dirtyRaw = restored.raw; rawBase = restored.base; rawProjectId = state.projectId; conflict = null; render(); }
        else { mode = "list"; dirtyRaw = state.raw; rawBase = ""; rawProjectId = null; conflict = null; render(); }
      }
      // Same project (a bee finished / planned event): keep the textarea untouched so typing, caret & undo survive.
      return;
    }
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
          if (nextMode === "raw") {
            enterRaw();
            render();
          } else {
            if (!(await confirmLeaveRaw("switch to Checklist"))) return;
            if (rawProjectId || state.projectId) parkedDrafts.delete(rawProjectId || state.projectId);
            mode = nextMode;
            dirtyRaw = state.raw;
            conflict = null;
            render();
          }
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
          const r = await api("/api/planned/save", { projectId: state.projectId || getProjectId?.(), content: starter, expectedRaw: "" });
          applyData(r, { saved: true }); onData(state);
          toast("Created planned.md", { ms: 2000 });
        } catch (err) { toast(err.message, { error: true }); }
        return;
      }
      if (e.target.closest("[data-plan-cancel]")) {
        if (!(await confirmLeaveRaw("leave the Markdown editor"))) return;
        if (rawProjectId || state.projectId) parkedDrafts.delete(rawProjectId || state.projectId);
        mode = "list"; dirtyRaw = state.raw; conflict = null; render(); return;
      }
      if (e.target.closest("[data-plan-reload]")) {
        // v1.2.26 audit R2: 1-click "Reload latest": re-open the editor on what is on disk now (drops the user's draft)
        if (mode !== "raw" || saving) return;
        try {
          const latest = await api(`/api/planned?projectId=${encodeURIComponent(rawProjectId || state.projectId || getProjectId?.() || "")}`);
          applyData(latest, { saved: true }); onData(state);
          enterRaw(); render();
          toast("Loaded the latest planned.md", { ms: 1800 });
        } catch (err) { toast(`Could not reload planned.md: ${err.message}`, { error: true }); }
        return;
      }
      if (e.target.closest("[data-plan-overwrite]")) {
        // v1.2.26 audit R2: explicit overwrite: re-base on the current file (so it is a deliberate replace, never blind)
        if (mode !== "raw" || saving) return;
        const ta = root.querySelector("#planRawTa");
        dirtyRaw = ta ? ta.value : dirtyRaw;
        try {
          const latest = await api(`/api/planned?projectId=${encodeURIComponent(rawProjectId || state.projectId || getProjectId?.() || "")}`);
          if (String(latest?.projectId || "") && rawProjectId && latest.projectId !== rawProjectId) throw new Error("the project changed - reopen the editor");
          rawBase = String(latest?.raw || "");
        } catch (err) { toast(err.message, { error: true }); return; }
        conflict = null;
        root.querySelector("[data-plan-save]")?.click();
        return;
      }
      if (e.target.closest("[data-plan-save]")) {
        if (mode !== "raw" || saving) return; // a stale Save click after a project switch / double click never writes
        const ta = root.querySelector("#planRawTa");
        const content = ta ? ta.value : dirtyRaw;
        dirtyRaw = content; saving = true; render();
        const savePid = rawProjectId || state.projectId || getProjectId?.();
        try {
          const r = await api("/api/planned/save", { projectId: savePid, content, expectedRaw: rawBase });
          saving = false; mode = "list";
          applyData(r, { saved: true, savedProjectId: savePid }); onData(state);
          toast("Saved planned.md", { ms: 1800 });
        } catch (err) {
          saving = false;
          dirtyRaw = content; // v1.2.26 audit R2: the re-render below must show the user's text, never the opened one
          if (err?.status === 409 && mode === "raw") { conflict = { message: err.message }; render(); return; }
          render();
          toast(err.message, { error: true });
        }
      }
    });

    root.addEventListener("change", async (e) => {
      const cb = e.target.closest("input[type='checkbox'][data-plan-line]");
      if (!cb) return;
      const line = Number(cb.dataset.planLine);
      const done = cb.checked;
      // v1.2.26 audit: send the item's text so the server refuses (409) when a bee shifted the lines in the meantime
      const item = state.waves.flatMap((w) => w.items || []).find((it) => it.line === line);
      cb.disabled = true;
      try {
        const r = await api("/api/planned/toggle", { projectId: state.projectId || getProjectId?.(), line, done, ...(item ? { text: item.text } : {}) });
        applyData(r); onData(state);
      } catch (err) {
        cb.checked = !done; cb.disabled = false;
        toast(err.message, { error: true });
        if (err?.status === 409) refresh(); // v1.2.26 audit R2: the list is stale - show what is on disk now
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
        const r = await api("/api/planned/add", { projectId: state.projectId || getProjectId?.(), waveTitle, text });
        applyData(r); onData(state);
        const inp = root.querySelector(".plan-add-text");
        if (inp) { inp.value = ""; inp.focus(); }
      } catch (err) { toast(err.message, { error: true }); }
    });
  }

  return { render: applyData, refresh, getState: () => state, isRawDirty };
}
