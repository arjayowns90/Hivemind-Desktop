// v1.3.0 built-in Browser: the tab strip above the address bar (DOM only; every rule lives in browser_tabs.js).
// Elements are kept and updated in place, so a page that changes its title under the pointer never eats a click.
import { groupColorHex, activeTab, dropTarget, groupById, groupTabs } from "./browser_tabs.js";
import { cssZoom } from "./hold_move.js";

const GLOBE = '<svg viewBox="0 0 24 24" aria-hidden="true"><use href="#i-globe"/></svg>';
const DRAG_SLOP_PX = 5;
export const hostOf = (url) => { try { return new URL(url).host.replace(/^www\./, ""); } catch { return ""; } };
export const tabTitle = (t) => t.title || hostOf(t.url) || "New tab";
export const groupName = (g) => g.title || (typeof g.color === "string" && g.color.startsWith("#") ? "Custom group" : `${g.color[0].toUpperCase()}${g.color.slice(1)} group`);
/** Route external http(s) favicons through the safe same-origin proxy so strict img-src 'self' data: blob: stays intact. */
export function faviconSrc(raw, withToken = null) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) {
    const proxied = `/api/browser/favicon?url=${encodeURIComponent(s)}`;
    return typeof withToken === "function" ? withToken(proxied) : proxied;
  }
  return s;
}

/** The strip's elements in order: { key, kind: "group" | "tab", hidden, group, tab?, html, tip, ... } (pure). */
export function stripItems(s, { esc, live = null, canMute = false, withToken = null } = {}) {
  const out = []; let last = null;
  for (const t of s.tabs) {
    const g = t.groupId ? groupById(s, t.groupId) : null;
    if (g && g.id !== last) {
      const n = groupTabs(s, g.id).length;
      out.push({ key: `g:${g.id}`, kind: "group", id: g.id, group: g, cls: `br-group${g.title ? "" : " unnamed"}${g.collapsed ? " collapsed" : ""}`,
        html: `<i class="br-gdot" aria-hidden="true"></i>${g.title ? `<span class="br-gname">${esc(g.title)}</span>` : ""}${g.collapsed ? `<span class="br-gcount">${n}</span>` : ""}`,
        tip: `${groupName(g)} · ${n} tab${n === 1 ? "" : "s"} — click to ${g.collapsed ? "show" : "hide"} them` });
    }
    last = g?.id || null;
    const sound = canMute && (t.muted || t.playingAudio);
    const fav = t.favicon ? faviconSrc(t.favicon, withToken) : "";
    const icon = t.loading ? '<span class="br-spin"></span>' : t.private ? '<span class="br-priv-ico" title="Private">🕶</span>' : fav ? `<img src="${esc(fav)}" alt="" referrerpolicy="no-referrer" draggable="false">` : GLOBE;
    const soundTip = t.muted ? "Unmute tab" : "Mute tab";
    out.push({ key: `t:${t.id}`, kind: "tab", id: t.id, group: g, hidden: Boolean(g?.collapsed), on: t.id === s.activeId,
      cls: `br-tab${t.pinned ? " pinned" : ""}${t.id === s.activeId ? " on" : ""}${t.private ? " private" : ""}${t.sleeping ? " sleeping" : ""}${live && t.url && !live.has(t.id) ? " lazy" : ""}`,
      html: `<span class="br-fav" aria-hidden="true">${icon}</span>${t.pinned ? "" : `<span class="br-title">${esc(tabTitle(t))}</span>`}`
        + (t.sleeping && !t.pinned ? '<span class="br-sleep-dot" aria-hidden="true" title="Sleeping tab">💤</span>' : "")
        + (sound ? (t.pinned ? `<span class="br-sound" aria-hidden="true">${t.muted ? "🔇" : "🔊"}</span>` : `<button type="button" class="br-sound" data-brt="mute" tabindex="-1" aria-label="${soundTip}" data-tip="${soundTip}">${t.muted ? "🔇" : "🔊"}</button>`) : "")
        + (t.pinned ? "" : '<button type="button" class="br-x" data-brt="close" tabindex="-1" aria-label="Close tab">×</button>'),
      tip: `${tabTitle(t)}${t.url ? ` — ${t.url.length > 90 ? `${t.url.slice(0, 90)}…` : t.url}` : ""}${t.private ? " (Private)" : ""}${t.sleeping ? " · sleeping" : ""}${t.pinned ? " (pinned)" : ""}${sound ? (t.muted ? " · muted" : " · playing sound") : ""}` });
  }
  return out;
}

/** host: the .br-tabs element. on: { activate(id), close(id), add(), mute(id), toggleGroup(id), move(id, index, groupId) }. */
export function createTabStrip(host, { esc, getState, on, withToken = null }) {
  host.innerHTML = '<span class="br-strip-grip" data-br-strip-drag="tabs" data-tip="Drag to move or stack row" aria-label="Drag Tabs strip">⋮⋮</span><div class="br-tablist"></div><button type="button" class="br-newtab" data-brt="new" aria-label="New tab" data-tip="New tab">+</button>';
  const list = host.querySelector(".br-tablist"); const els = new Map(); let shownActive = null; let drag = null; let dragged = false;
  const isVertical = () => host.dataset.orient === "vertical";

  function render(opts = {}) {
    const items = stripItems(getState(), { esc, withToken, ...opts }); const keys = new Set(items.map((i) => i.key));
    for (const [k, el] of els) if (!keys.has(k)) { el.remove(); els.delete(k); }
    items.forEach((it, i) => {
      let el = els.get(it.key);
      if (!el) {
        el = document.createElement("div"); els.set(it.key, el); el.tabIndex = 0;
        if (it.kind === "tab") { el.setAttribute("role", "tab"); el.dataset.brTab = it.id; } else { el.setAttribute("role", "button"); el.dataset.brGroup = it.id; }
      }
      const cls = it.cls + (drag?.moving && drag.id === it.id && it.kind === "tab" ? " dragging" : "");
      if (el.className !== cls) el.className = cls;
      if (el._html !== it.html) { el._html = it.html; el.innerHTML = it.html; }
      if (el.dataset.tip !== it.tip) { el.dataset.tip = it.tip; el.setAttribute("aria-label", it.tip); }
      if (it.kind === "tab") el.setAttribute("aria-selected", String(it.on)); else el.setAttribute("aria-expanded", String(!it.group.collapsed));
      el.hidden = Boolean(it.hidden);
      if (it.group) { el.dataset.group = it.group.id; el.style.setProperty("--grp", groupColorHex(it.group.color)); } else { delete el.dataset.group; el.style.removeProperty("--grp"); }
      if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null);
    });
    const a = activeTab(getState());
    if (a && a.id !== shownActive) { shownActive = a.id; reveal(els.get(`t:${a.id}`)); }
  }
  /** Keep the tab in front inside the strip when there are more tabs than fit. */
  function reveal(el) {
    if (!el || el.hidden) return;
    const l = list.getBoundingClientRect(); const r = el.getBoundingClientRect(); const z = cssZoom(list);
    if (isVertical()) {
      if (r.top < l.top) list.scrollTop -= (l.top - r.top) / z;
      else if (r.bottom > l.bottom) list.scrollTop += (r.bottom - l.bottom) / z;
    } else {
      if (r.left < l.left) list.scrollLeft -= (l.left - r.left) / z;
      else if (r.right > l.right) list.scrollLeft += (r.right - l.right) / z;
    }
  }

  host.addEventListener("click", (e) => {
    if (dragged) { dragged = false; return; }
    const act = e.target.closest("[data-brt]")?.dataset.brt; const tab = e.target.closest("[data-br-tab]")?.dataset.brTab; const grp = e.target.closest("[data-br-group]")?.dataset.brGroup;
    if (act === "new") on.add(); else if (act === "close") on.close(tab); else if (act === "mute") on.mute(tab); else if (tab) on.activate(tab); else if (grp) on.toggleGroup(grp);
  });
  host.addEventListener("keydown", (e) => {
    if ((e.key !== "Enter" && e.key !== " ") || !e.target.matches("[data-br-tab], [data-br-group]")) return;
    e.preventDefault(); e.target.click();
  });
  host.addEventListener("mousedown", (e) => { if (e.button === 1) e.preventDefault(); }); // no auto-scroll mark
  host.addEventListener("auxclick", (e) => {
    if (e.ctrlKey || e.metaKey) return; // Ctrl+Middle-click docks the browser pane via flex_dock, never closes a tab
    const id = e.button === 1 ? e.target.closest("[data-br-tab]")?.dataset.brTab : null; if (!id) return;
    e.preventDefault(); if (!getState().tabs.find((t) => t.id === id)?.pinned) on.close(id);
  });
  host.addEventListener("wheel", (e) => { if (!isVertical() && !e.ctrlKey && list.scrollWidth > list.clientWidth) { e.preventDefault(); list.scrollLeft += e.deltaY || e.deltaX; } }, { passive: false });
  list.addEventListener("error", (e) => { if (e.target.tagName === "IMG") e.target.outerHTML = GLOBE; }, true); // a site icon that does not load

  // ---- drag to reorder, also into and out of groups (horizontal or vertical)
  const mark = document.createElement("div"); mark.className = "br-drop"; mark.hidden = true; host.append(mark);
  const boxes = () => [...list.children].filter((el) => !el.hidden).map((el) => {
    const r = el.getBoundingClientRect();
    return isVertical()
      ? { kind: el.dataset.brTab ? "tab" : "group", id: el.dataset.brTab || el.dataset.brGroup, left: r.top, right: r.bottom }
      : { kind: el.dataset.brTab ? "tab" : "group", id: el.dataset.brTab || el.dataset.brGroup, left: r.left, right: r.right };
  });
  function endDrag(drop) {
    if (!drag) return; const d = drag; drag = null;
    try { d.el.releasePointerCapture(d.pointerId); } catch { /* released already */ }
    d.el.classList.remove("dragging"); d.el.style.transform = ""; mark.hidden = true;
    mark.style.left = ""; mark.style.top = "";
    if (d.moving && drop && d.to) on.move(d.id, d.to.index, d.to.targetGroupId);
  }
  list.addEventListener("pointerdown", (e) => {
    dragged = false; const el = e.target.closest("[data-br-tab]");
    if (e.button !== 0 || !el || e.target.closest("[data-brt]")) return;
    drag = { id: el.dataset.brTab, el, x: e.clientX, y: e.clientY, vert: isVertical(), pointerId: e.pointerId, moving: false, to: null };
  });
  list.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const coord = drag.vert ? e.clientY : e.clientX;
    const start = drag.vert ? drag.y : drag.x;
    if (!drag.moving) {
      if (Math.abs(coord - start) < DRAG_SLOP_PX) return;
      drag.moving = true; dragged = true; drag.el.classList.add("dragging");
      try { drag.el.setPointerCapture(drag.pointerId); } catch { /* pointer is gone */ }
    }
    const z = cssZoom(list);
    drag.el.style.transform = drag.vert ? `translateY(${(coord - start) / z}px)` : `translateX(${(coord - start) / z}px)`;
    drag.to = dropTarget(getState(), drag.id, boxes(), coord);
    const h = host.getBoundingClientRect();
    if (drag.vert) {
      mark.style.left = "";
      mark.style.top = `${Math.max(0, Math.min(h.height, drag.to.x - h.top)) / z}px`;
    } else {
      mark.style.top = "";
      mark.style.left = `${Math.max(0, Math.min(h.width, drag.to.x - h.left)) / z}px`;
    }
    mark.hidden = false;
  });
  list.addEventListener("pointerup", (e) => { if (e.pointerId === drag?.pointerId) endDrag(true); });
  list.addEventListener("pointercancel", () => endDrag(false));
  list.addEventListener("lostpointercapture", () => endDrag(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && drag?.moving) { e.preventDefault(); e.stopPropagation(); endDrag(false); } }, true);

  return { render, reveal, isDragging: () => Boolean(drag?.moving) };
}
