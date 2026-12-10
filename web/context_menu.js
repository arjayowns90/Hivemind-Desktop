// v1.2.2 reusable context-menu engine (Antigravity-dark): icons, shortcut hints, separators, danger items, checked
// items, nested hover submenus (›), viewport edge clamping, full keyboard support (↑ ↓ Home End Enter Space → ← Esc),
// outside-click / blur / resize / scroll dismiss.
//
// Item shape: { label, icon?, hint?, danger?, disabled?, checked?, hidden?, title?, action?(), submenu?: Item[] }
// or "-" for a separator. menuHtml() is pure (unit-tested in Node); createContextMenu() is the DOM layer.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const SEPARATOR = "-";
const isSep = (it) => it === SEPARATOR || it?.separator === true;

/** Drop hidden items, empty submenus, and leading / trailing / doubled separators. */
export function normalizeItems(items) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it) continue;
    if (isSep(it)) { if (out.length && !isSep(out[out.length - 1])) out.push(SEPARATOR); continue; }
    if (it.hidden || typeof it.label !== "string" || !it.label) continue;
    if (it.submenu) {
      const sub = normalizeItems(it.submenu);
      if (!sub.length) { out.push({ ...it, submenu: undefined, disabled: true }); continue; }
      out.push({ ...it, submenu: sub }); continue;
    }
    out.push(it);
  }
  while (out.length && isSep(out[out.length - 1])) out.pop();
  return out;
}

/** Markup for one menu level (items must be normalized). Item buttons carry data-i = index in that level. */
export function menuHtml(items, { level = 0 } = {}) {
  const rows = items.map((it, i) => {
    if (isSep(it)) return `<div class="ctx-sep" role="separator"></div>`;
    const cls = ["ctx-item", it.danger ? "danger" : "", it.disabled ? "disabled" : "", it.submenu ? "has-sub" : "", it.checked ? "checked" : ""].filter(Boolean).join(" ");
    return `<button type="button" class="${cls}" role="${it.checked !== undefined ? "menuitemcheckbox" : "menuitem"}" data-i="${i}" tabindex="-1"`
      + `${it.disabled ? ' aria-disabled="true"' : ""}${it.submenu ? ' aria-haspopup="menu" aria-expanded="false"' : ""}${it.checked !== undefined ? ` aria-checked="${Boolean(it.checked)}"` : ""}${it.title ? ` data-tip="${esc(it.title)}"` : ""}>`
      + `<span class="ctx-ico" aria-hidden="true">${it.checked ? "✓" : esc(it.icon || "")}</span><span class="ctx-label">${esc(it.label)}</span>`
      + `${it.hint ? `<span class="ctx-hint">${esc(it.hint)}</span>` : ""}${it.submenu ? `<span class="ctx-sub" aria-hidden="true">›</span>` : ""}</button>`;
  });
  return `<div class="ctx-menu" role="menu" data-level="${level}">${rows.join("")}</div>`;
}

/** Clamp a w x h box at (x, y) inside the viewport (vw x vh) with a margin. */
export function clampToViewport(x, y, w, h, vw, vh, margin = 6) {
  return {
    x: Math.round(Math.max(margin, Math.min(x, vw - w - margin))),
    y: Math.round(Math.max(margin, Math.min(y, vh - h - margin))),
  };
}

/**
 * DOM engine. register(selector, build) adds a provider; on `contextmenu` the first provider whose selector matches
 * the target (registration order) and returns items wins. No match = the native menu (inputs keep copy / paste).
 */
export function createContextMenu({ doc = document, win = window, onError = (e) => console.warn("[context menu]", e) } = {}) {
  const providers = [];
  let levels = []; // [{ el, items, active }]
  let lastFocus = null;

  const isOpen = () => levels.length > 0;
  function closeFrom(level) {
    while (levels.length > level) {
      const l = levels.pop();
      l.el.remove();
      if (levels.length) levels[levels.length - 1].el.querySelector(".ctx-item.sub-open")?.classList.remove("sub-open");
    }
  }
  function close({ restoreFocus = false } = {}) {
    if (!isOpen()) return;
    closeFrom(0);
    if (restoreFocus && lastFocus?.isConnected) { try { lastFocus.focus({ preventScroll: true }); } catch { /* gone */ } }
    lastFocus = null;
  }

  function place(el, x, y, { parentRect = null } = {}) {
    el.style.left = "0px"; el.style.top = "0px";
    const r = el.getBoundingClientRect();
    const vw = win.innerWidth; const vh = win.innerHeight;
    let px = x; let py = y;
    if (parentRect) { // submenu: right of the parent item, or flipped to its left when it would overflow
      px = parentRect.right - 2;
      if (px + r.width > vw - 6) px = parentRect.left - r.width + 2;
      py = parentRect.top - 5;
    }
    const c = clampToViewport(px, py, r.width, r.height, vw, vh);
    el.style.left = `${c.x}px`; el.style.top = `${c.y}px`;
  }

  function openLevel(items, x, y, opts = {}) {
    const level = levels.length;
    const host = doc.createElement("div");
    host.innerHTML = menuHtml(items, { level });
    const el = host.firstElementChild;
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    doc.body.appendChild(el);
    levels.push({ el, items, active: -1 });
    place(el, x, y, opts);
    return levels[level];
  }

  function focusItem(level, i) {
    const l = levels[level]; if (!l) return;
    const btns = [...l.el.querySelectorAll(".ctx-item")];
    btns.forEach((b) => b.classList.toggle("focus", Number(b.dataset.i) === i));
    l.active = i;
    const b = l.el.querySelector(`.ctx-item[data-i="${i}"]`);
    if (b) { try { b.focus({ preventScroll: true }); } catch { /* not focusable */ } }
  }
  function move(level, dir) {
    const l = levels[level]; if (!l) return;
    const idx = l.items.map((it, i) => (isSep(it) || it.disabled ? -1 : i)).filter((i) => i >= 0);
    if (!idx.length) return;
    const pos = idx.indexOf(l.active);
    const next = dir === "first" ? idx[0] : dir === "last" ? idx[idx.length - 1] : idx[(pos + (dir > 0 ? 1 : -1) + idx.length) % idx.length] ?? idx[0];
    closeFrom(level + 1);
    focusItem(level, next);
  }
  function openSub(level, i, { focusFirst = false } = {}) {
    const l = levels[level]; const it = l?.items[i];
    if (!it?.submenu || it.disabled) return;
    if (levels[level + 1]?.parentIndex === i) { if (focusFirst) move(level + 1, "first"); return; }
    closeFrom(level + 1);
    const btn = l.el.querySelector(`.ctx-item[data-i="${i}"]`);
    btn.classList.add("sub-open"); btn.setAttribute("aria-expanded", "true");
    const sub = openLevel(it.submenu, 0, 0, { parentRect: btn.getBoundingClientRect() });
    sub.parentIndex = i;
    if (focusFirst) move(level + 1, "first");
  }
  async function activate(level, i) {
    const it = levels[level]?.items[i];
    if (!it || isSep(it) || it.disabled) return;
    if (it.submenu) { openSub(level, i, { focusFirst: true }); return; }
    close({ restoreFocus: true });
    if (typeof it.action === "function") { try { await it.action(); } catch (e) { onError(e); } }
  }

  /** Open a menu at viewport coordinates. Returns false when there is nothing to show. */
  function open(items, x, y) {
    const list = normalizeItems(items);
    close();
    if (!list.length) return false;
    lastFocus = doc.activeElement;
    openLevel(list, x, y);
    return true;
  }

  // ---- pointer
  doc.addEventListener("pointerover", (e) => {
    const btn = e.target.closest?.(".ctx-menu .ctx-item"); if (!btn) return;
    const level = levels.findIndex((l) => l.el.contains(btn)); if (level < 0) return;
    const i = Number(btn.dataset.i);
    focusItem(level, i);
    const it = levels[level].items[i];
    if (it.submenu && !it.disabled) openSub(level, i); else closeFrom(level + 1);
  });
  doc.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".ctx-menu .ctx-item"); if (!btn) return;
    e.preventDefault(); e.stopPropagation();
    const level = levels.findIndex((l) => l.el.contains(btn));
    if (level >= 0) activate(level, Number(btn.dataset.i));
  }, true);
  doc.addEventListener("pointerdown", (e) => { if (isOpen() && !e.target.closest?.(".ctx-menu")) close(); }, true);
  win.addEventListener("blur", () => close());
  win.addEventListener("resize", () => close());
  doc.addEventListener("scroll", (e) => { if (isOpen() && !(e.target instanceof Element && e.target.closest(".ctx-menu"))) close(); }, true);

  // ---- keyboard (capture: the menu owns the keys while open)
  doc.addEventListener("keydown", (e) => {
    if (!isOpen()) return;
    const level = levels.length - 1; const l = levels[level];
    const k = e.key;
    if (k === "Escape") { e.preventDefault(); e.stopPropagation(); if (level > 0) { closeFrom(level); focusItem(level - 1, levels[level - 1].active); } else close({ restoreFocus: true }); return; }
    if (k === "ArrowDown") move(level, 1);
    else if (k === "ArrowUp") move(level, -1);
    else if (k === "Home") move(level, "first");
    else if (k === "End") move(level, "last");
    else if (k === "ArrowRight") { if (l.active >= 0) openSub(level, l.active, { focusFirst: true }); }
    else if (k === "ArrowLeft") { if (level > 0) { closeFrom(level); focusItem(level - 1, levels[level - 1].active); } }
    else if (k === "Enter" || k === " ") { if (l.active >= 0) activate(level, l.active); }
    else if (k === "Tab") { close(); return; }
    else return;
    e.preventDefault(); e.stopPropagation();
  }, true);

  // ---- providers
  doc.addEventListener("contextmenu", (e) => {
    if (e.target.closest?.(".ctx-menu")) { e.preventDefault(); return; }
    for (const p of providers) {
      const el = e.target.closest?.(p.selector);
      if (!el) continue;
      let items;
      try { items = p.build(el, e); } catch (err) { onError(err); continue; }
      if (!items || !normalizeItems(items).length) continue;
      e.preventDefault();
      let x = e.clientX; let y = e.clientY;
      if (!x && !y) { const r = el.getBoundingClientRect(); x = r.left + 12; y = r.bottom - 4; } // keyboard (ContextMenu / Shift+F10)
      open(items, x, y);
      return;
    }
  });

  return {
    /** Add a provider: build(element, event) -> items (falsy / [] = fall through to the next provider). */
    register(selector, build) { providers.push({ selector, build }); return this; },
    open, close, get isOpen() { return isOpen(); },
    get selectors() { return providers.map((p) => p.selector); },
  };
}
