// v1.2.29 Start Work / Stop Work timers inside the Protocol & Wave card.
// Closed: just a compact ⏱ icon button on the protocol row (#wtPill) with a tiny glowing dot while a timer is armed
// (amber = the next due timer is a start, red = a stop) — zero extra height. Clicking ⏱ opens the panel below the row:
// a summary header ("⏱ Start 06:00 · Stop 17:00" + live countdown badge), two compact rows (time · Once/Daily ·
// protocol/mode · Set/Clear) and quick "+30m / +1h / +2h" stop presets. ⏱ again, Escape, × or a click outside closes it.
// The 1 s countdown interval only runs while at least one timer is armed (no idle CPU).

const PROTO = { full_tilt: "Full Tilt", normal: "Normal", end_now: "End Now", wind_down: "Wind Down" };

/** "1h 54m 03s" / "54m 03s" / "42s" (whole seconds, never negative). */
export function fmtCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (h) return `${h}h ${pad(m)}m ${pad(r)}s`;
  if (m) return `${m}m ${pad(r)}s`;
  return `${r}s`;
}

/** Collapsed pill text: "Timers" when nothing is armed, else "Start 06:00 · Stop 17:00" (daily marked ↻). */
export function timersSummary(view) {
  const parts = [];
  for (const [k, lbl] of [["start", "Start"], ["stop", "Stop"]]) {
    const t = view?.[k];
    if (t?.enabled && t.targetAt != null) parts.push(`${lbl} ${t.time}${t.repeat === "daily" ? " ↻" : ""}`);
  }
  return parts.length ? parts.join(" · ") : "Timers";
}

/** The nearest armed timer: { kind, remainingMs } or null. offsetMs = server clock - client clock. */
export function nextDue(view, nowMs, offsetMs = 0) {
  let best = null;
  for (const k of ["stop", "start"]) {
    const t = view?.[k];
    if (!t?.enabled || t.targetAt == null) continue;
    const rem = t.targetAt - (nowMs + offsetMs);
    if (!best || rem < best.remainingMs) best = { kind: k, remainingMs: rem };
  }
  return best;
}

export function createWorkTimersUi(root, { api, apiDelete, toast = () => {}, getContext = () => ({}), pill: pillEl = null }) {
  const $ = (sel) => root.querySelector(sel);
  const doc = root.ownerDocument || document;
  const pill = pillEl || doc.getElementById("wtPill"), dot = pill.querySelector(".wt-dot");
  const panel = $("#wtPanel"), sumEl = $("#wtSummary"), cdEl = $("#wtCountdown");
  let view = null; let offsetMs = 0; let ticker = null;

  const sig = (v, k) => (v?.[k] ? `${v[k].time}|${v[k].repeat}|${k === "start" ? v[k].protocol : v[k].mode}` : "");
  /** Copy the saved timers into the row inputs (only rows that are not being edited right now). */
  const fill = (kinds = ["start", "stop"]) => {
    if (!view) return;
    for (const k of kinds) {
      const t = view[k];
      const row = root.querySelector(`.wt-row[data-kind="${k}"]`);
      if (row.contains(document.activeElement) && document.activeElement !== row.querySelector("[data-wt-set]")) continue;
      row.querySelector(".wt-time").value = t.time;
      row.querySelector(".wt-repeat").value = t.repeat;
      row.querySelector(".wt-act").value = k === "start" ? t.protocol : t.mode;
    }
  };
  const renderRows = () => {
    for (const k of ["start", "stop"]) {
      const t = view?.[k];
      const row = root.querySelector(`.wt-row[data-kind="${k}"]`);
      const armed = Boolean(t?.enabled && t.targetAt != null);
      row.classList.toggle("armed", armed);
      row.querySelector("[data-wt-set]").textContent = armed ? "Update" : "Set";
      row.querySelector("[data-wt-clear]").disabled = !armed;
      const st = row.querySelector(".wt-st");
      st.textContent = armed ? fmtCountdown(t.targetAt - (Date.now() + offsetMs)) : (t?.lastFiredAt ? "fired" : "off");
      st.dataset.tip = armed ? `${k === "start" ? "Starts" : "Stops"} at ${new Date(t.targetAt).toLocaleString()}${t.repeat === "daily" ? " (daily)" : ""}` : (t?.lastResult || "Not set");
    }
  };
  const renderCountdown = () => {
    const due = nextDue(view, Date.now(), offsetMs);
    if (!due) { cdEl.hidden = true; cdEl.textContent = ""; return; }
    cdEl.hidden = false;
    cdEl.dataset.kind = due.kind;
    cdEl.textContent = `${due.kind === "stop" ? "stop" : "start"} in ${fmtCountdown(due.remainingMs)}`;
  };
  const syncTicker = () => {
    const armed = Boolean(nextDue(view, Date.now(), offsetMs));
    if (armed && !ticker) ticker = setInterval(() => { renderCountdown(); if (!panel.hidden) renderRows(); }, 1000);
    if (!armed && ticker) { clearInterval(ticker); ticker = null; }
  };
  const render = () => {
    const summary = timersSummary(view);
    sumEl.textContent = summary;
    const due = nextDue(view, Date.now(), offsetMs);
    pill.classList.toggle("armed", Boolean(due));
    if (dot) { dot.hidden = !due; if (due) dot.dataset.kind = due.kind; else delete dot.dataset.kind; }
    pill.dataset.tip = due ? `Start & stop work timers — ${summary}` : "Start & stop work timers";
    renderCountdown(); renderRows(); syncTicker();
  };
  const setView = (v) => {
    if (!v || typeof v !== "object" || !v.start || !v.stop) return;
    const prev = view;
    view = v;
    // a timer changed elsewhere (API, another window, a daily re-arm) while the rows are open: show the saved values
    if (prev && !panel.hidden) fill(["start", "stop"].filter((k) => sig(prev, k) !== sig(v, k)));
    if (Number.isFinite(v.nowMs)) offsetMs = v.nowMs - Date.now();
    render();
  };
  const load = async () => { try { setView(await api("/api/work-timers")); } catch { /* server not ready: the next SSE event fills it */ } };

  const setOpen = (open) => {
    if (open === !panel.hidden) return;
    panel.hidden = !open; root.hidden = !open; // closed: the whole strip is display:none (zero height in the card)
    pill.setAttribute("aria-expanded", String(open));
    root.classList.toggle("open", open);
    if (open) { fill(); renderRows(); }
  };
  pill.addEventListener("click", () => setOpen(panel.hidden));
  // a click outside the panel (and outside ⏱, which toggles itself) or Escape collapses back to the icon
  const onDown = (e) => { if (!panel.hidden && !root.contains(e.target) && !pill.contains(e.target)) setOpen(false); };
  const onKey = (e) => {
    if (e.key !== "Escape" || panel.hidden) return;
    const refocus = root.contains(doc.activeElement);
    setOpen(false);
    if (refocus) pill.focus();
  };
  doc.addEventListener("pointerdown", onDown, true);
  doc.addEventListener("keydown", onKey);
  const save = async (kind, extra = {}) => {
    const row = root.querySelector(`.wt-row[data-kind="${kind}"]`);
    const time = row.querySelector(".wt-time").value;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) && !("targetAt" in extra)) { toast("Pick a time (HH:MM)", { error: true }); return; }
    const t = { repeat: row.querySelector(".wt-repeat").value, enabled: true };
    if (!("targetAt" in extra)) t.time = time;
    if (kind === "start") { t.protocol = row.querySelector(".wt-act").value; const ctx = getContext(); t.projectId = ctx.projectId || null; t.threadId = ctx.threadId || null; }
    else t.mode = row.querySelector(".wt-act").value;
    try {
      const v = await api("/api/work-timers", { [kind]: { ...t, ...extra } });
      setView(v); fill();
      const x = v[kind];
      toast(`${kind === "start" ? "Start" : "Stop"} timer set for ${x.time}${x.repeat === "daily" ? " daily" : ""} (${PROTO[kind === "start" ? x.protocol : x.mode]}) — in ${fmtCountdown(x.targetAt - (Date.now() + offsetMs))}`, { ms: 2600 });
    } catch (e) { toast(e.message, { error: true }); }
  };
  root.addEventListener("click", async (e) => {
    if (e.target.closest("#wtClose")) { setOpen(false); pill.focus(); return; }
    const set = e.target.closest("[data-wt-set]");
    if (set) return save(set.dataset.wtSet);
    const clr = e.target.closest("[data-wt-clear]");
    if (clr) {
      try { setView(await apiDelete(`/api/work-timers/${clr.dataset.wtClear}`)); toast(`${clr.dataset.wtClear === "start" ? "Start" : "Stop"} timer cleared`, { ms: 1600 }); } catch (err) { toast(err.message, { error: true }); }
      return;
    }
    const q = e.target.closest("[data-wt-quick]");
    if (q) {
      const mins = Number(q.dataset.wtQuick);
      const at = Date.now() + offsetMs + mins * 60000;
      const row = root.querySelector('.wt-row[data-kind="stop"]');
      row.querySelector(".wt-repeat").value = "once";
      return save("stop", { targetAt: at });
    }
  });

  return {
    load, setView, render,
    get open() { return !panel.hidden; },
    setOpen,
    get view() { return view; },
    /** SSE "work_timer_fired": refresh the strip; the caller shows the toast / desktop notification. */
    fired(d) { if (d && typeof d === "object") load(); },
    destroy() { clearInterval(ticker); ticker = null; doc.removeEventListener("pointerdown", onDown, true); doc.removeEventListener("keydown", onKey); },
  };
}
