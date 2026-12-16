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
    const cls = ["ctx-item", it.danger ? "danger" : "", it.disabled ? "disabled" : "", it.submenu ? "has-sub" : "", it.checked ? "checked" : "", it.strong ? "strong" : ""].filter(Boolean).join(" ");
    const tint = /^#[0-9a-f]{6}$/i.test(it.color || "") ? ` style="color:${it.color}"` : ""; // v1.3.0: coloured icon (tab groups)
    return `<button type="button" class="${cls}" role="${it.checked !== undefined ? "menuitemcheckbox" : "menuitem"}" data-i="${i}" tabindex="-1"`
      + `${it.disabled ? ' aria-disabled="true"' : ""}${it.submenu ? ' aria-haspopup="menu" aria-expanded="false"' : ""}${it.checked !== undefined ? ` aria-checked="${Boolean(it.checked)}"` : ""}${it.title ? ` data-tip="${esc(it.title)}"` : ""}>`
      + `<span class="ctx-ico" aria-hidden="true"${tint}>${it.checked ? "✓" : esc(it.icon || "")}</span><span class="ctx-label">${esc(it.label)}</span>`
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

const rectsOverlap = (x, y, w, h, r) => Boolean(r && r.width > 0 && r.height > 0 && x < r.right && x + w > r.left && y < r.bottom && y + h > r.top);

/**
 * Place a w x h menu at (x, y) inside (vw x vh) while staying completely outside `avoid` (e.g. a live
 * native Browser pane) whenever any clear side around `avoid` can hold it — flipping menus & submenus
 * cleanly into their own pane instead of spilling across a divider and freezing playing video.
 */
export function clampAvoidRect(x, y, w, h, vw, vh, avoid, { parentRect = null, margin = 6 } = {}) {
  let px = x; let py = y;
  if (parentRect) {
    px = parentRect.right - 2;
    if (px + w > vw - margin) px = parentRect.left - w + 2;
    py = parentRect.top - 5;
  }
  const base = clampToViewport(px, py, w, h, vw, vh, margin);
  if (!avoid || !rectsOverlap(base.x, base.y, w, h, avoid)) return base;

  const fits = (cx, cy) => {
    const rx = Math.round(cx); const ry = Math.round(cy);
    return rx >= margin && ry >= margin && rx + w <= vw - margin && ry + h <= vh - margin && !rectsOverlap(rx, ry, w, h, avoid);
  };
  const cyClamped = Math.max(margin, Math.min(base.y, vh - h - margin));
  const cxClamped = Math.max(margin, Math.min(base.x, vw - w - margin));
  const leftOfAvoid = [Math.min(parentRect ? parentRect.left - w + 2 : x, avoid.left - w - margin), cyClamped];
  const rightOfAvoid = [Math.max(parentRect ? parentRect.right - 2 : x, avoid.right + margin), cyClamped];
  const aboveAvoid = [cxClamped, Math.min(y, avoid.top - h - margin)];
  const belowAvoid = [cxClamped, Math.max(y, avoid.bottom + margin)];

  const cands = [];
  if (parentRect) {
    cands.push([parentRect.left - w + 2, cyClamped], [parentRect.right - 2, cyClamped], leftOfAvoid, rightOfAvoid, aboveAvoid, belowAvoid);
  } else {
    if (x <= avoid.left + 8) cands.push(leftOfAvoid, aboveAvoid, belowAvoid, rightOfAvoid);
    else if (x >= avoid.right - 8) cands.push(rightOfAvoid, aboveAvoid, belowAvoid, leftOfAvoid);
    else if (y <= avoid.top + 8) cands.push(aboveAvoid, leftOfAvoid, rightOfAvoid, belowAvoid);
    else if (y >= avoid.bottom - 8) cands.push(belowAvoid, leftOfAvoid, rightOfAvoid, aboveAvoid);
    else cands.push(leftOfAvoid, rightOfAvoid, aboveAvoid, belowAvoid);
  }
  for (const [cx, cy] of cands) {
    if (fits(cx, cy)) return { x: Math.round(cx), y: Math.round(cy) };
  }
  return base;
}

/** v1.2.5: input types that hold editable text (checkboxes, buttons, ranges... are not text fields). */
const TEXT_INPUTS = new Set(["", "text", "search", "url", "tel", "email", "password", "number"]);
/** The text field a right-click landed in (input / textarea / contenteditable), or null. */
export function editableTarget(target) {
  const el = target?.closest?.("input, textarea, [contenteditable=''], [contenteditable='true']") || null;
  if (!el) return null;
  if (el.tagName === "INPUT" && !TEXT_INPUTS.has(String(el.getAttribute("type") || "").toLowerCase())) return null;
  return el;
}
/**
 * v1.2.5 edit state for the dark Cut / Copy / Paste / Select All menu: { field, editable, readOnly, selection }.
 * `selection` is the selected text inside the field (selectionStart..End) or the page selection.
 */
export function editState(target, win = globalThis.window) {
  const field = editableTarget(target);
  let selection = "";
  if (field && (field.tagName === "INPUT" || field.tagName === "TEXTAREA")) {
    try { const a = field.selectionStart; const b = field.selectionEnd; if (a != null && b != null && b > a) selection = String(field.value || "").slice(a, b); } catch { /* type without selection API */ }
  } else {
    try { selection = String(win?.getSelection?.() || ""); } catch { selection = ""; }
  }
  const readOnly = Boolean(field && (field.readOnly || field.disabled || field.getAttribute?.("aria-readonly") === "true"));
  return { field, editable: Boolean(field), readOnly, selection };
}

/**
 * DOM engine. register(selector, build) adds a provider; on `contextmenu` the first provider whose selector matches
 * the target (registration order) and returns items wins.
 * v1.2.5: the white native WebView2 menu (Back / Refresh / Save as / Print) never shows: every right-click is
 * prevented. Text fields and selected text get the dark `edit(state, target)` items first (provider items below a
 * separator), `wrap(items, providerEl, event, selector)` may decorate a provider's items (e.g. a "Panel ›" submenu),
 * and `fallback(target, event)` supplies the menu when no provider matched (panel body / top bar / nothing).
 */
/** Serialize normalized menu items for the native floating popup window and collect id -> action callbacks. */
export function serializeMenuItems(items, actions = new Map(), prefix = "") {
  const out = [];
  (Array.isArray(items) ? items : []).forEach((it, i) => {
    if (isSep(it)) { out.push({ separator: true }); return; }
    const id = prefix ? `${prefix}.${i}` : String(i);
    const hasSub = Array.isArray(it.submenu) && it.submenu.length > 0;
    if (!hasSub && !it.disabled && typeof it.action === "function") actions.set(id, it.action);
    out.push({
      id: hasSub ? null : id,
      label: String(it.label || ""),
      icon: it.icon ? String(it.icon) : null,
      hint: it.hint ? String(it.hint) : null,
      color: /^#[0-9a-f]{6}$/i.test(it.color || "") ? it.color : null,
      separator: false,
      danger: Boolean(it.danger),
      disabled: Boolean(it.disabled),
      checked: Boolean(it.checked),
      strong: Boolean(it.strong),
      submenu: hasSub ? serializeMenuItems(it.submenu, actions, id).items : [],
    });
  });
  return { items: out, actions };
}

/** Flat wire items for one menu level (used by the dual-surface Browser Shadow DOM mirror). */
export function serializeLevelItems(items) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (isSep(it)) { out.push({ separator: true }); continue; }
    out.push({
      label: String(it.label || ""),
      icon: it.icon ? String(it.icon) : null,
      hint: it.hint ? String(it.hint) : null,
      color: /^#[0-9a-f]{6}$/i.test(it.color || "") ? it.color : null,
      separator: false,
      danger: Boolean(it.danger),
      disabled: Boolean(it.disabled),
      checked: Boolean(it.checked),
      strong: Boolean(it.strong),
      hasSub: Array.isArray(it.submenu) && it.submenu.length > 0,
    });
  }
  return out;
}

function readMenuTheme(doc, win) {
  try {
    const cs = win.getComputedStyle(doc.body || doc.documentElement);
    const v = (name) => cs.getPropertyValue(name)?.trim() || null;
    return {
      bg: v("--surface"),
      hoverBg: v("--surface-2"),
      border: v("--line"),
      sep: v("--line-soft"),
      text: v("--text-2"),
      textHover: v("--text"),
      muted: v("--muted"),
      accent: v("--accent"),
      font: v("--font"),
      mono: v("--mono"),
    };
  } catch {
    return {};
  }
}

export function createContextMenu({ doc = document, win = window, onError = (e) => console.warn("[context menu]", e), edit = null, wrap = null, fallback = null, prepare = null, overlayMenu = null } = {}) {
  const providers = [];
  let levels = []; // [{ el, items, active, parentIndex? }]
  let lastFocus = null;
  let openSeq = 0;
  let mirrored = false;
  let mirrorSeq = 0;

  const isOpen = () => levels.length > 0;

  function syncOverlay() {
    const stage = overlayMenu?.liveStage?.();
    const canSync = Boolean(levels.length && stage?.rect && typeof overlayMenu?.sync === "function");
    const overlapsStage = canSync && levels.some((l) => {
      const r = l.el.getBoundingClientRect();
      return rectsOverlap(r.left, r.top, r.width, r.height, stage.rect);
    });
    if (!overlapsStage) {
      for (const l of levels) delete l.el.dataset.overlayMirror;
      if (mirrored) {
        mirrored = false;
        mirrorSeq = 0;
        try { overlayMenu?.hide?.(); } catch { /* ignore */ }
      }
      return;
    }
    const seq = openSeq;
    mirrorSeq = seq;
    const wireLevels = levels.map((l, idx) => {
      l.el.dataset.overlayMirror = "1";
      const r = l.el.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        scrollTop: l.el.scrollTop || 0,
        active: l.active,
        subOpen: levels[idx + 1]?.parentIndex ?? -1,
        items: serializeLevelItems(l.items),
      };
    });
    const ok = overlayMenu.sync({
      levels: wireLevels,
      theme: readMenuTheme(doc, win),
      onHover: (level, index) => {
        if (mirrorSeq !== seq || !levels[level]) return;
        const it = levels[level].items[index];
        focusItem(level, index, { fromOverlay: true });
        if (it?.submenu && !it.disabled) openSub(level, index);
        else if (levels.length > level + 1) closeFrom(level + 1);
      },
      onPick: (level, index) => {
        if (mirrorSeq !== seq || !levels[level]) return;
        activate(level, index);
      },
      onClose: () => {
        if (mirrorSeq !== seq) return;
        close({ skipOverlayHide: true });
      },
    });
    mirrored = Boolean(ok);
    if (!mirrored) {
      mirrorSeq = 0;
      for (const l of levels) delete l.el.dataset.overlayMirror;
    }
  }

  function closeFrom(level, { sync = true } = {}) {
    let popped = false;
    while (levels.length > level) {
      const l = levels.pop();
      l.el.remove();
      popped = true;
      if (levels.length) {
        const prev = levels[levels.length - 1].el.querySelector(".ctx-item.sub-open");
        if (prev) { prev.classList.remove("sub-open"); prev.setAttribute("aria-expanded", "false"); }
      }
    }
    if (popped && sync && levels.length) syncOverlay();
  }
  function close({ restoreFocus = false, keepOverlay = false, skipOverlayHide = false } = {}) {
    openSeq++;
    const hadMirror = mirrored;
    if (!keepOverlay) {
      mirrored = false;
      mirrorSeq = 0;
    }
    if (hadMirror && !keepOverlay && !skipOverlayHide) {
      try { overlayMenu?.hide?.(); } catch { /* ignore */ }
    }
    if (!levels.length && !hadMirror) return;
    closeFrom(0, { sync: false });
    if (restoreFocus && lastFocus?.isConnected) { try { lastFocus.focus({ preventScroll: true }); } catch { /* gone */ } }
    lastFocus = null;
  }

  function place(el, x, y, { parentRect = null } = {}) {
    el.style.left = "0px"; el.style.top = "0px";
    const r = el.getBoundingClientRect();
    const vw = win.innerWidth; const vh = win.innerHeight;
    let px = x; let py = y;
    if (parentRect) {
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
    // Mark before append/measure when a live Browser stage exists so CSS animation is disabled (exact 1:1 bounds)
    // and airspace never sees an un-mirrored .ctx-menu frame.
    if (overlayMenu?.liveStage?.()) el.dataset.overlayMirror = "1";
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("scroll", () => { if (mirrored) syncOverlay(); }, { passive: true });
    doc.body.appendChild(el);
    levels.push({ el, items, active: -1 });
    place(el, x, y, opts);
    return levels[level];
  }

  function focusItem(level, i, { fromOverlay = false, skipOverlayHover = false } = {}) {
    const l = levels[level]; if (!l) return;
    const btns = [...l.el.querySelectorAll(".ctx-item")];
    btns.forEach((b) => b.classList.toggle("focus", Number(b.dataset.i) === i));
    l.active = i;
    if (!fromOverlay) {
      const b = l.el.querySelector(`.ctx-item[data-i="${i}"]`);
      if (b) { try { b.focus({ preventScroll: true }); } catch { /* not focusable */ } }
      if (mirrored && !skipOverlayHover) {
        try { overlayMenu?.hover?.(level, i, levels[level + 1]?.parentIndex ?? -1); } catch { /* ignore */ }
      }
    }
  }
  function move(level, dir, { sync = true } = {}) {
    const l = levels[level]; if (!l) return;
    const idx = l.items.map((it, i) => (isSep(it) || it.disabled ? -1 : i)).filter((i) => i >= 0);
    if (!idx.length) return;
    const pos = idx.indexOf(l.active);
    const next = dir === "first" ? idx[0] : dir === "last" ? idx[idx.length - 1] : idx[(pos + (dir > 0 ? 1 : -1) + idx.length) % idx.length] ?? idx[0];
    closeFrom(level + 1, { sync });
    focusItem(level, next, { skipOverlayHover: !sync });
  }
  function openSub(level, i, { focusFirst = false } = {}) {
    const l = levels[level]; const it = l?.items[i];
    if (!it?.submenu || it.disabled) return;
    if (levels[level + 1]?.parentIndex === i) { if (focusFirst) move(level + 1, "first"); return; }
    closeFrom(level + 1, { sync: false });
    const btn = l.el.querySelector(`.ctx-item[data-i="${i}"]`);
    btn.classList.add("sub-open"); btn.setAttribute("aria-expanded", "true");
    const sub = openLevel(it.submenu, 0, 0, { parentRect: btn.getBoundingClientRect() });
    sub.parentIndex = i;
    if (focusFirst) move(level + 1, "first", { sync: false });
    syncOverlay();
  }
  async function activate(level, i) {
    const it = levels[level]?.items[i];
    if (!it || isSep(it) || it.disabled) return;
    if (it.submenu) { openSub(level, i, { focusFirst: true }); return; }
    close({ restoreFocus: true });
    if (typeof it.action === "function") { try { await it.action(); } catch (e) { onError(e); } }
  }

  /** Open a menu at exact viewport coordinates (clamped only to viewport). Mirrors over live Browser without shifting or freezing video. */
  function open(items, x, y) {
    const list = normalizeItems(items);
    close({ keepOverlay: Boolean(list.length && mirrored) });
    if (!list.length) return false;
    lastFocus = doc.activeElement;
    openLevel(list, x, y);
    syncOverlay();
    return true;
  }

  // ---- pointer
  doc.addEventListener("pointerover", (e) => {
    const btn = e.target.closest?.(".ctx-menu .ctx-item"); if (!btn) return;
    const level = levels.findIndex((l) => l.el.contains(btn)); if (level < 0) return;
    const i = Number(btn.dataset.i);
    const it = levels[level].items[i];
    const willOpenSub = Boolean(it?.submenu && !it.disabled && levels[level + 1]?.parentIndex !== i);
    const willCloseSub = Boolean(!(it?.submenu && !it.disabled) && levels.length > level + 1);
    focusItem(level, i, { skipOverlayHover: willOpenSub || willCloseSub });
    if (it.submenu && !it.disabled) openSub(level, i); else closeFrom(level + 1);
  });
  doc.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".ctx-menu .ctx-item"); if (!btn) return;
    e.preventDefault(); e.stopPropagation();
    const level = levels.findIndex((l) => l.el.contains(btn));
    if (level >= 0) activate(level, Number(btn.dataset.i));
  }, true);
  doc.addEventListener("pointerdown", (e) => { if (!e.target.closest?.(".ctx-menu")) close(); }, true);
  win.addEventListener("blur", () => { if (!mirrored) close(); });
  win.addEventListener("resize", () => close());
  doc.addEventListener("scroll", (e) => { if (isOpen() && !(e.target instanceof Element && e.target.closest(".ctx-menu"))) close(); }, true);

  // ---- keyboard (capture: the menu owns the keys while open)
  doc.addEventListener("keydown", (e) => {
    if (!isOpen()) { if (e.key === "Escape") openSeq++; return; }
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
  /** The items a right-click on `target` shows: [items, anchorElement] (items may be empty). */
  function resolve(target, e) {
    let items = null; let anchor = target;
    for (const p of providers) {
      const el = target.closest?.(p.selector);
      if (!el) continue;
      let got;
      try { got = p.build(el, e); } catch (err) { onError(err); continue; }
      if (!got || !normalizeItems(got).length) continue;
      if (wrap) { try { got = wrap(got, el, e, p.selector) || got; } catch (err) { onError(err); } }
      items = got; anchor = el; break;
    }
    if (!items && fallback) { try { items = fallback(target, e) || null; } catch (err) { onError(err); items = null; } }
    if (edit) {
      const st = editState(target, win);
      if (st.editable || st.selection) {
        let ed = null;
        try { ed = edit(st, target, e); } catch (err) { onError(err); }
        if (ed?.length) items = [...ed, ...(items?.length ? [SEPARATOR, ...items] : [])];
      }
    }
    return [items || [], anchor];
  }
  doc.addEventListener("contextmenu", (e) => {
    e.preventDefault(); // never the white native browser menu, anywhere
    if (!(e.target instanceof Element) || e.target.closest(".ctx-menu")) return;
    const seq = ++openSeq;
    const target = e.target;
    const cx = e.clientX; const cy = e.clientY;
    const showNow = () => {
      if (seq !== openSeq || !target.isConnected) return;
      const [items, el] = resolve(target, { target, clientX: cx, clientY: cy });
      if (!normalizeItems(items).length) { close(); return; }
      let x = cx; let y = cy;
      if (!x && !y) { const r = el.getBoundingClientRect(); x = r.left + 12; y = r.bottom - 4; } // keyboard (ContextMenu / Shift+F10)
      open(items, x, y);
    };
    let pending = null;
    if (prepare) { try { pending = prepare(target, e); } catch (err) { onError(err); pending = null; } }
    if (pending && typeof pending.then === "function") {
      Promise.resolve(pending).catch(() => {}).then(showNow);
    } else {
      showNow();
    }
  });

  return {
    /** Add a provider: build(element, event) -> items (falsy / [] = fall through to the next provider). */
    register(selector, build) { providers.push({ selector, build }); return this; },
    open, openOverlay: open, close, get isOpen() { return isOpen(); },
    /** v1.2.5: the items a right-click on `target` would show (tests / keyboard callers). */
    itemsFor: (target, e = {}) => resolve(target, e)[0],
    get selectors() { return providers.map((p) => p.selector); },
  };
}
