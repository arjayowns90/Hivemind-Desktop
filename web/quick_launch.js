// v1.2.34 Quick Launch bar: a taskbar-style strip of the user's own shortcuts (files, folders, programs, web pages).
// Default place: under the whole chat window pane, exactly as wide as it. Drag the ⋮⋮ grip (or right-click > Dock
// position) to any side of the chat pane or of the app. The bar only ever opens something from a real mouse / keyboard
// click in it; Queen Bee can add a shortcut (small "added by Queen" tag) but never open one.
import { createReveal, makeStrip } from "./auto_hide.js";

export const QL_DOCKS = Object.freeze(["chat-bottom", "chat-top", "chat-left", "chat-right", "app-bottom", "app-top", "app-left", "app-right"]);
export const DOCK_LABEL = Object.freeze({
  "chat-bottom": "Under the chat", "chat-top": "Above the chat", "chat-left": "Left of the chat", "chat-right": "Right of the chat",
  "app-bottom": "Bottom of the app", "app-top": "Top of the app", "app-left": "Left edge of the app", "app-right": "Right edge of the app",
});
const KIND_ICON = { url: "🌐", folder: "📁", program: "🚀", file: "📄", missing: "⚠" };
const sideOf = (dock) => dock.split("-")[1]; const scopeOf = (dock) => dock.split("-")[0];
const APP_EDGE_PX = 36;
/** v1.3.12: "Open in File Explorer" is offered only for local file / folder shortcuts (never web addresses). */
export const canRevealInExplorer = (it) => Boolean(it && typeof it.target === "string" && it.target.trim() && it.kind !== "url" && !/^https?:\/\//i.test(it.target.trim()));

/** Dock position for a drop at (x, y): hugging the app's edge wins, inside the chat pane its nearest side, else the app's nearest side. */
export function dockForPoint(x, y, app, chat = null) {
  const nearest = (r) => Object.entries({ left: x - r.left, right: r.right - x, top: y - r.top, bottom: r.bottom - y }).sort((a, b) => a[1] - b[1])[0];
  const [aSide, aDist] = nearest(app);
  const inChat = chat && x >= chat.left && x <= chat.right && y >= chat.top && y <= chat.bottom;
  if (aDist <= APP_EDGE_PX && !(inChat && Math.abs(chat[aSide] - app[aSide]) < 2)) return `app-${aSide}`;
  return inChat ? `chat-${nearest(chat)[0]}` : `app-${aSide}`;
}

export function itemHtml(it, esc) {
  const gone = it.kind === "missing";
  const tip = gone ? `${it.label} — not found: ${it.target}` : `${it.label}\n${it.latestPattern ? `Newest match: ${it.resolvedName}` : it.target}`;
  return `<div class="ql-item${gone ? " gone" : ""}" data-ql="${esc(it.id)}" data-kind="${esc(it.kind || "file")}"${it.addedBy === "queen" ? ' data-by="queen"' : ""}>`
    + `<button type="button" class="ql-open" data-tip="${esc(tip)}" aria-label="Open ${esc(it.label)}"><span class="ql-ico" aria-hidden="true">${esc(it.icon || KIND_ICON[it.kind] || "📄")}</span><span class="ql-txt"><span class="ql-label">${esc(it.label)}</span>${it.addedBy === "queen" ? '<small class="ql-tag">added by Queen</small>' : ""}</span></button>`
    + `<button type="button" class="ql-x" aria-label="Remove ${esc(it.label)}" data-tip="Remove">×</button></div>`;
}

/**
 * createQuickLaunch({ dockWrap, chatPane, api, apiPatch, apiDelete, esc, toast, modal, confirmBox, openMenu, isMenuOpen, pickFolder, initial, onLayout })
 * chatPane() returns the dock pane that holds the chat (null while it is closed or popped out: the bar then sits at the
 * bottom of the app). Returns { load, place, menu, setDock, setAutoHide, openForm, get state }.
 */
export function createQuickLaunch({ dockWrap, chatPane, api, apiPatch, apiDelete, esc, toast, modal, confirmBox, isMenuOpen = () => false, isBrowserMode = () => false, beforeOpen = null, afterClose = null, pickFolder = null, initial = null, onLayout = () => {}, zoomOf = () => 1 }) {
  const doc = dockWrap.ownerDocument;
  let st = { dock: QL_DOCKS.includes(initial?.dock) ? initial.dock : "chat-bottom", autoHide: initial?.autoHide === true, items: [] };
  const host = doc.createElement("div"); host.className = "ql-host"; host.id = "quickLaunch"; host.dataset.noHold = ""; host.dataset.noDrag = "";
  const bar = doc.createElement("div"); bar.className = "ql-bar"; bar.setAttribute("role", "toolbar"); bar.setAttribute("aria-label", "Quick Launch");
  host.appendChild(bar);
  let strip = null; let reveal = null; let holder = null; let placedAs = "";

  function render() {
    bar.innerHTML = `<span class="ql-grip" data-tip="Drag to move the Quick Launch bar" aria-hidden="true">⋮⋮</span><div class="ql-items">${st.items.map((it) => itemHtml(it, esc)).join("")}</div>`
      + `<button type="button" class="ql-add" data-tip="Add a shortcut" aria-label="Add a shortcut">+${st.items.length ? "" : '<span class="ql-hint">Quick Launch</span>'}</button>`;
  }

  /** Put the bar where it belongs. Called after every dock render (panes are rebuilt) and after every change. */
  function place() {
    const pane = chatPane(); const want = scopeOf(st.dock) === "chat" && !pane ? "app-bottom" : st.dock;
    const side = sideOf(want); const next = scopeOf(want) === "chat" ? pane : dockWrap;
    const key = `${want}|${st.autoHide}`;
    if (next === holder && host.parentElement === next && placedAs === key) return;
    const wasOpen = Boolean(reveal?.isOpen && placedAs === key);
    if (holder) { holder.classList.remove("ql-holder"); delete holder.dataset.qlSide; delete holder.dataset.qlHide; delete holder.dataset.qlOpen; }
    reveal?.destroy(); reveal = null; strip?.remove(); strip = null;
    holder = next; placedAs = key;
    host.dataset.side = side; host.dataset.scope = scopeOf(want); host.dataset.dock = want;
    host.classList.toggle("ah-cell", st.autoHide); bar.classList.toggle("ah-panel", st.autoHide);
    if (st.autoHide) {
      host.dataset.ah = side; strip = makeStrip(doc, side, "Quick Launch"); host.prepend(strip);
      reveal = createReveal({
        host, panel: bar, side, isBrowserMode, beforeOpen, afterClose, isMenuOpen, startOpen: wasOpen,
        onChange: (on) => {
          if (holder) { if (on) holder.dataset.qlOpen = "1"; else delete holder.dataset.qlOpen; }
          onLayout();
        },
      });
      strip.addEventListener("click", () => reveal.open());
    } else delete host.dataset.ah;
    holder.classList.add("ql-holder"); holder.dataset.qlSide = side; if (st.autoHide) holder.dataset.qlHide = "1";
    if (st.autoHide && wasOpen) holder.dataset.qlOpen = "1";
    holder.appendChild(host);
    onLayout();
  }

  function accept(v) { if (v && Array.isArray(v.items)) { st = { dock: v.dock || st.dock, autoHide: v.autoHide === true, items: v.items }; render(); place(); } return v; }
  const run = async (fn, fail) => { try { return await fn(); } catch (e) { toast(e?.message || fail, { error: true }); return null; } };
  const load = async () => { try { accept(await api("/api/quick-launch")); } catch { /* offline: the bar keeps what it shows */ } };
  const patch = (p) => { Object.assign(st, p); place(); return run(async () => accept(await apiPatch("/api/quick-launch", p)), "Quick Launch not saved"); };
  const setDock = (dock) => (QL_DOCKS.includes(dock) ? patch({ dock }) : null);
  const setAutoHide = (on) => patch({ autoHide: Boolean(on) });
  const remove = (id) => run(async () => accept(await apiDelete(`/api/quick-launch/${encodeURIComponent(id)}`)), "Could not remove the shortcut");
  function move(id, by) {
    const ids = st.items.map((x) => x.id); const i = ids.indexOf(id); const j = i + by;
    if (i < 0 || j < 0 || j >= ids.length) return null;
    [ids[i], ids[j]] = [ids[j], ids[i]]; return patch({ order: ids });
  }

  /** Runs only from a trusted click event on a shortcut. */
  async function launch(id) {
    const it = st.items.find((x) => x.id === id); if (!it) return;
    const url = `/api/quick-launch/${encodeURIComponent(id)}/launch`;
    try { await api(url, { click: true }); toast(`Opening ${it.label}`, { ms: 1400 }); } catch (e) {
      if (!e?.data?.needsConfirm) { toast(e?.message || "Could not open it", { error: true }); load(); return; }
      if (!(await confirmBox({ title: "Open this program?", text: `Queen Bee added this shortcut and it starts a program: ${e.data.resolved}`, ok: "Open" }))) return;
      await run(async () => { await api(url, { click: true, confirm: true }); toast(`Opening ${it.label}`, { ms: 1400 }); load(); }, "Could not open it");
    }
  }

  /** v1.3.12 right-click > Open in File Explorer: the server resolves the newest match / file / folder and selects it. */
  const revealInExplorer = (id) => run(async () => { await api(`/api/quick-launch/${encodeURIComponent(id)}/reveal`, { click: true }); }, "Could not open File Explorer");

  function openForm(it = null) {
    const { form: f, close } = modal(`<form class="modal small ql-form"><h3>${it ? "Edit shortcut" : "Add a shortcut"}</h3>
      <label class="field">File, folder, program or web address<span class="path-row"><input name="target" required maxlength="2048" autocomplete="off" placeholder="C:\\Folder\\App.exe or https://example.com" value="${esc(it?.target || "")}">${pickFolder ? '<button type="button" class="btn" data-pick>Folder…</button>' : ""}</span></label>
      <label class="field">Name<input name="label" maxlength="40" autocomplete="off" placeholder="Taken from the target when empty" value="${esc(it?.label || "")}"></label>
      <div class="ql-form-row"><label class="field">Always open the newest file matching<input name="latestPattern" maxlength="160" autocomplete="off" placeholder="Optional, e.g. MyApp*_setup.exe" value="${esc(it?.latestPattern || "")}"></label>
      <label class="field ql-f-ico">Icon<input name="icon" maxlength="8" autocomplete="off" placeholder="🚀" value="${esc(it?.icon || "")}"></label></div>
      <div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">${it ? "Save" : "Add"}</button></div></form>`);
    const field = (n) => f.elements.namedItem(n);
    field("target").focus();
    f.querySelector("[data-x]").onclick = () => close();
    const pick = f.querySelector("[data-pick]"); if (pick) pick.onclick = async () => { try { const p = await pickFolder("Choose a folder"); if (p) field("target").value = p; } catch { /* cancelled */ } };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const body = { ...(it ? { id: it.id, ...(it.latestKey ? { latestKey: it.latestKey } : {}) } : {}), addedBy: "user" };
      for (const k of ["target", "label", "latestPattern", "icon"]) body[k] = field(k).value.trim();
      try { accept(await api("/api/quick-launch", body)); close(); } catch (err) { f.querySelector("[data-msg]").textContent = err.message; }
    };
  }

  const call = (fn, ...a) => () => fn(...a);
  /** Right-click menu of the bar, or of one shortcut (`id`). */
  function menu(id = null) {
    const i = st.items.findIndex((x) => x.id === id); const it = st.items[i];
    const vertical = ["left", "right"].includes(sideOf(st.dock));
    return [
      { label: "Add shortcut…", icon: "+", action: call(openForm) },
      ...(it ? [
        { label: `Edit "${it.label}"…`, icon: "✎", action: call(openForm, it) },
        ...(canRevealInExplorer(it) ? [{ label: "Open in File Explorer", icon: "📂", action: call(revealInExplorer, it.id) }] : []),
        { label: "Remove shortcut", icon: "×", danger: true, action: call(remove, it.id) },
        { label: vertical ? "Move up" : "Move left", icon: vertical ? "↑" : "←", disabled: i === 0, action: call(move, it.id, -1) },
        { label: vertical ? "Move down" : "Move right", icon: vertical ? "↓" : "→", disabled: i === st.items.length - 1, action: call(move, it.id, 1) },
      ] : [{ label: "Remove shortcut", icon: "×", disabled: !st.items.length, submenu: st.items.length ? st.items.map((x) => ({ label: x.label, action: call(remove, x.id) })) : undefined }]),
      "-",
      { label: "Dock position", icon: "▭", submenu: QL_DOCKS.map((d) => ({ label: DOCK_LABEL[d], checked: d === st.dock, action: call(setDock, d) })) },
      { label: "Auto-hide", icon: "⇥", checked: st.autoHide, action: call(setAutoHide, !st.autoHide) },
    ];
  }

  bar.addEventListener("click", (e) => {
    const row = e.target.closest("[data-ql]");
    if (e.target.closest(".ql-add")) { openForm(); return; }
    if (row && e.target.closest(".ql-x")) { remove(row.dataset.ql); return; }
    if (row && e.target.closest(".ql-open") && e.isTrusted) launch(row.dataset.ql); // script-made clicks never open anything
  });
  bar.addEventListener("wheel", (e) => { const l = bar.querySelector(".ql-items"); if (l.scrollWidth > l.clientWidth && !e.ctrlKey && e.deltaY) { l.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });

  // ---- drag the bar (grip or its empty part) to another side
  bar.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.closest("button")) return;
    e.preventDefault();
    const x0 = e.clientX; const y0 = e.clientY; let ghost = null; let dock = null;
    const move_ = (ev) => {
      if (!ghost && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
      if (!ghost) { ghost = doc.createElement("div"); ghost.className = "ql-drop"; doc.body.appendChild(ghost); doc.body.classList.add("dock-dragging"); }
      const app = dockWrap.getBoundingClientRect(); const pane = chatPane()?.getBoundingClientRect() || null;
      dock = dockForPoint(ev.clientX, ev.clientY, app, pane);
      const r = scopeOf(dock) === "chat" ? pane : app; const s = sideOf(dock); const t = 40 * zoomOf();
      Object.assign(ghost.style, {
        left: `${s === "right" ? r.right - t : r.left}px`, top: `${s === "bottom" ? r.bottom - t : r.top}px`,
        width: `${s === "left" || s === "right" ? t : r.width}px`, height: `${s === "top" || s === "bottom" ? t : r.height}px`,
      });
      ghost.textContent = s === "left" || s === "right" ? "" : DOCK_LABEL[dock];
    };
    const end = (ev) => {
      doc.defaultView.removeEventListener("pointermove", move_, true); doc.defaultView.removeEventListener("pointerup", end, true);
      doc.defaultView.removeEventListener("pointercancel", end, true); doc.defaultView.removeEventListener("keydown", key, true); doc.defaultView.removeEventListener("blur", end);
      if (!ghost) return;
      ghost.remove(); doc.body.classList.remove("dock-dragging");
      if (ev?.type === "pointerup" && dock && dock !== st.dock) setDock(dock);
    };
    const key = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); end(null); } };
    doc.defaultView.addEventListener("pointermove", move_, true); doc.defaultView.addEventListener("pointerup", end, true);
    doc.defaultView.addEventListener("pointercancel", end, true); doc.defaultView.addEventListener("keydown", key, true); doc.defaultView.addEventListener("blur", end);
  });

  render();
  return { host, load, place, menu, setDock, setAutoHide, openForm, reveal: () => reveal?.open(), get state() { return { ...st, placed: host.dataset.dock || null, open: reveal ? reveal.isOpen : null }; } };
}
