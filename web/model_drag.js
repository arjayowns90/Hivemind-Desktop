// v1.2.18 smooth pointer-based model card reorder (LIVE READS #models grid; v1.2.20: two sections, drag stays in its section).
// Native HTML5 drag (draggable="true") is unreliable inside Tauri 2's WebView2 (its own drag-drop handler eats or
// stutters the drag), shows no lifted card and no drop position, and dropping on the 8 px grid gap was lost. This module
// replaces it with Pointer Events:
//   - a press on a card that moves past DRAG_SLOP px lifts a fixed-position clone (.mcard-ghost) anchored at the exact
//     grab offset; the original card stays in the grid as a dimmed dashed .mcard-placeholder slot;
//   - card rects are measured ONCE when the drag starts (and again only after a scroll / resize), never per pointermove;
//   - pointer moves are coalesced by frameCoalescer to at most one GPU-composited transform + drop-bar update per frame;
//   - computeDropSlot() (pure) maps the pointer to an insertion slot across multi-row grids, gaps and row ends, and a
//     glowing .mcard-drop-bar marks it (only when the drop would actually change the order);
//   - Escape, a right-click, pointercancel, lost pointer capture or window blur cancel cleanly with nothing left behind.
// The geometry / order math is pure and shared by web/app.js and tests/v1218_model_drag.test.mjs.
import { frameCoalescer } from "./hold_move.js";

export const DRAG_SLOP = 5;
/** Presses on these never start a card drag (the BURN / NORMAL / SAVE pill keeps working with a plain click). */
export const DRAG_IGNORE = "[data-prio], button, a, input, select, textarea, [contenteditable], [data-no-drag]";
export const DRAG_BODY_CLASS = "mcard-dragging-body";
export const PLACEHOLDER_CLASS = "mcard-placeholder";
export const GHOST_CLASS = "mcard-ghost";
export const BAR_CLASS = "mcard-drop-bar";
export const GHOST_LIFT = "scale(1.035) rotate(-0.8deg)";

/**
 * v1.2.20 pure: does this provider run on a metered quota (weekly / 5-hour windows)? Flagship CLIs and anything that
 * reports a 7d or 5h usage percentage are "Quota models"; the rest (Copilot, Qwen Code, Aider, OpenCode, Ollama,
 * LM Studio, custom local:* servers) are "Budget, BYOK & Local".
 */
export function isQuotaProvider(p) {
  return !!p && (p.tier === "flagship" || p.usage?.weeklyPct != null || p.usage?.fiveHPct != null);
}

/**
 * v1.2.20 pure: split the providers rendered in LIVE READS into the two #models sections, each keeping its relative
 * priority order. Shown = installed, or reporting weekly usage; the rest are counted as `hidden` ("+N not installed").
 * v1.2.21: a BYOK harness waiting for an API key (needsApiKey) is never shown; `hidden` = needsApiKey + notInstalled.
 * v1.2.22: likewise an installed login CLI waiting on sign-in (needsSignIn);
 * `hidden` = needsSignIn + needsApiKey + notInstalled.
 */
export function splitModelGroups(providers) {
  const list = Array.isArray(providers) ? providers : [];
  const shown = list.filter((p) => p && (p.available || p.usage?.weeklyPct != null) && !p.needsApiKey && !p.needsSignIn);
  const quota = []; const unmetered = []; const needsSignIn = []; const needsApiKey = []; const notInstalled = [];
  for (const p of shown) (isQuotaProvider(p) ? quota : unmetered).push(p);
  // the hidden rest: login CLIs waiting on sign-in, BYOK harnesses waiting for a key, providers simply not installed
  for (const p of list) if (!shown.includes(p)) (p?.needsSignIn === true ? needsSignIn : p?.needsApiKey === true ? needsApiKey : notInstalled).push(p);
  return { quota, unmetered, hidden: needsSignIn.length + needsApiKey.length + notInstalled.length, needsSignIn, needsApiKey, notInstalled };
}

/**
 * v1.2.28 pure: the toast text after a one-click "Update Models" (POST /api/models/refresh). `nameOf` maps a provider id
 * to its display name (api.js longName).
 */
export function modelsRefreshToast(r, nameOf = (id) => id) {
  const added = Array.isArray(r?.added) ? r.added.filter((a) => a && a.available) : [];
  const defaults = Array.isArray(r?.updatedDefaults) ? r.updatedDefaults : [];
  let text;
  if (added.length) {
    const n = added.length;
    const names = added.slice(0, 3).map((a) => a.label || a.model).join(", ");
    text = `Models updated · ${n} new model${n === 1 ? "" : "s"} found (${names}${n > 3 ? `, +${n - 3} more` : ""})`;
  } else if (defaults.length) {
    const d = defaults[0];
    // the seat label is "<Seat> · <Model>[ (agy)]": name the model only
    const model = String(d.label || "").split(" · ").slice(1).join(" · ").replace(/ \(agy\)$/, "") || d.to || "its CLI default";
    text = `Models updated · ${nameOf(d.providerId)} now defaults to ${model}`;
  } else text = "All models up to date";
  const rc = r?.sources?.remoteCatalog;
  const skip = /no GitHub repository|under tests/i.test(String(rc?.error || ""));
  if (rc && rc.ok === false && !skip) text += ` · GitHub catalog offline${rc.from === "cache" ? " (using saved copy)" : ""}`;
  return text;
}

/**
 * Pure: move `dragId` so it sits right before `insertBeforeId` (null / unknown = the end). Unknown dragId = unchanged copy.
 */
export function reorderIds(ids, dragId, insertBeforeId) {
  const list = [...ids];
  if (!list.includes(dragId) || insertBeforeId === dragId) return list; // "before itself" never moves anything
  // v1.2.26 audit R2: filter() removed EVERY copy of a duplicated id but re-inserted one, so the list shrank and
  // applyProviderOrder() then wrote `undefined` slots into the priority order sent to /api/priority. Remove one copy only.
  const rest = [...list]; rest.splice(rest.indexOf(dragId), 1);
  const at = insertBeforeId == null ? -1 : rest.indexOf(insertBeforeId);
  rest.splice(at < 0 ? rest.length : at, 0, dragId);
  return rest;
}

/**
 * Pure: the full provider order after moving `dragId` among the SHOWN providers only. Hidden (not installed / no usage)
 * providers keep their absolute positions; the shown ones fill the remaining slots in their new relative order.
 *   allIds   every provider id in the current priority order
 *   shownIds the ids rendered as cards, in that same relative order
 */
export function applyProviderOrder(allIds, shownIds, dragId, insertBeforeId) {
  const shown = new Set(shownIds);
  const visible = allIds.filter((id) => shown.has(id));
  const next = reorderIds(visible, dragId, insertBeforeId);
  let i = 0;
  return allIds.map((id) => (shown.has(id) ? next[i++] : id));
}

/** Pure: group card rects ({ id, left, top, width, height }) into visual rows (tops within half a card height). */
export function groupRows(cards) {
  const rows = [];
  for (const c of cards) {
    const row = rows.find((r) => Math.abs(r.top - c.top) <= Math.max(1, Math.min(r.height, c.height) / 2));
    if (row) { row.cards.push(c); row.bottom = Math.max(row.bottom, c.top + c.height); row.top = Math.min(row.top, c.top); }
    else rows.push({ top: c.top, bottom: c.top + c.height, height: c.height, cards: [c] });
  }
  for (const r of rows) { r.cards.sort((a, b) => a.left - b.left); r.height = r.bottom - r.top; }
  rows.sort((a, b) => a.top - b.top);
  return rows;
}

/**
 * Pure drop-slot hit test. `cards` = cached rects in DOM (= priority) order, including the dragged card's own slot.
 * Picks the closest visual row (clamped to the first / last row), then the slot inside it by card horizontal centers,
 * so gaps between cards and the space past a row's last card resolve correctly.
 * Returns { insertBeforeId, insertIndex, barX, barTop, barHeight, changed } (null when there are no cards).
 */
export function computeDropSlot(cards, x, y, dragId, { gap = 8 } = {}) {
  if (!cards?.length) return null;
  const rows = groupRows(cards);
  const vertical = rows.length > 1 && rows.every((r) => r.cards.length === 1);
  if (vertical) {
    const list = rows.map((r) => r.cards[0]);
    const ids = list.map((c) => c.id);
    const k = list.findIndex((c) => y < c.top + c.height / 2);
    let insertBeforeId; let barTop;
    if (k >= 0) {
      const c = list[k]; const prev = list[k - 1];
      insertBeforeId = c.id;
      barTop = prev ? (prev.top + prev.height + c.top) / 2 : c.top - gap / 2;
    } else {
      const last = list[list.length - 1];
      insertBeforeId = null;
      barTop = last.top + last.height + gap / 2;
    }
    if (insertBeforeId === dragId) { const n = ids[ids.indexOf(dragId) + 1]; insertBeforeId = n ?? null; }
    const order = reorderIds(ids, dragId, insertBeforeId);
    const changed = ids.includes(dragId) && order.some((id, i) => id !== ids[i]);
    const ref = list[0];
    return { insertBeforeId, insertIndex: order.indexOf(dragId), barX: ref.left, barTop, barWidth: ref.width, barHeight: 3, vertical: true, changed };
  }
  let row = rows[0]; let best = Infinity;
  for (const r of rows) {
    const d = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    if (d < best) { best = d; row = r; }
  }
  const ids = cards.map((c) => c.id);
  const k = row.cards.findIndex((c) => x < c.left + c.width / 2);
  let insertBeforeId; let barX;
  if (k >= 0) {
    const c = row.cards[k]; const prev = row.cards[k - 1];
    insertBeforeId = c.id;
    barX = prev ? (prev.left + prev.width + c.left) / 2 : c.left - gap / 2;
  } else {
    const last = row.cards[row.cards.length - 1];
    const next = ids[ids.indexOf(last.id) + 1];
    insertBeforeId = next ?? null;
    barX = last.left + last.width + gap / 2;
  }
  if (insertBeforeId === dragId) { const n = ids[ids.indexOf(dragId) + 1]; insertBeforeId = n ?? null; }
  const order = reorderIds(ids, dragId, insertBeforeId);
  const changed = ids.includes(dragId) && order.some((id, i) => id !== ids[i]);
  return { insertBeforeId, insertIndex: order.indexOf(dragId), barX, barTop: row.top, barHeight: row.height, changed };
}

/** Measure every card of `box` once (DOM order). */
export function measureCards(box, selector = ".mcard") {
  return [...box.querySelectorAll(selector)].map((el) => {
    const r = el.getBoundingClientRect();
    return { id: el.dataset.id, left: r.left, top: r.top, width: r.width, height: r.height };
  });
}

/**
 * attachModelDrag(box, { onDrop({ dragId, insertBeforeId, insertIndex }), onEnd({ dropped, cancelled }) }) -> controller
 * v1.2.20: a grabbed card is measured and dropped only among the cards of its own `group` container (`.models-grid`),
 * so the drop slot never snaps across the Quota / Budget, BYOK & Local sections. onDrop also receives `groupIds`.
 * controller: { isDragging(), cancel(), destroy() }. onDrop runs only for drops that change the order; onEnd always
 * runs after a real drag (dropped or cancelled), after every ghost / bar / class has been removed.
 */
export function attachModelDrag(box, { selector = ".mcard", group = ".models-grid", ignore = DRAG_IGNORE, slop = DRAG_SLOP, gap = 8, onDrop, onEnd, raf, caf } = {}) {
  const doc = box.ownerDocument || globalThis.document; const win = doc.defaultView || globalThis.window;
  let press = null; // { pointerId, id, x0, y0 } between pointerdown and activation
  let drag = null; // active drag state
  let x = 0; let y = 0;
  const frame = frameCoalescer(paint, raf !== undefined || caf !== undefined ? { raf, caf } : undefined);

  const cardById = (id) => [...box.querySelectorAll(selector)].find((c) => c.dataset.id === id) || null;
  const listen = (on) => {
    const m = on ? "addEventListener" : "removeEventListener";
    win[m]("pointermove", move, true); win[m]("pointerup", up, true); win[m]("pointercancel", lost, true);
    win[m]("pointerdown", otherButton, true); win[m]("mousedown", otherButton, true); win[m]("contextmenu", ctx, true);
    win[m]("keydown", key, true); win[m]("blur", lost); win[m]("scroll", dirty, true); win[m]("resize", dirty);
  };

  function down(e) {
    if (press || drag || e.button !== 0 || e.ctrlKey || e.altKey) return;
    const card = e.target?.closest?.(selector);
    if (!card || !box.contains(card) || e.target.closest(ignore)) return;
    press = { pointerId: e.pointerId, id: card.dataset.id, x0: e.clientX, y0: e.clientY };
    x = e.clientX; y = e.clientY;
    listen(true);
  }
  function move(e) {
    if (!press && !drag) return;
    if ((drag || press).pointerId !== e.pointerId) return;
    x = e.clientX; y = e.clientY;
    if (drag) { e.stopPropagation(); e.preventDefault(); frame.schedule(); return; }
    if (e.buttons !== undefined && !(e.buttons & 1)) return end(true); // the button was released outside the window
    if (Math.hypot(x - press.x0, y - press.y0) > slop) start(e);
  }
  function start(e) {
    const card = cardById(press.id);
    if (!card) return end(true);
    e.stopPropagation(); e.preventDefault();
    const r = card.getBoundingClientRect();
    const grabX = press.x0 - r.left; const grabY = press.y0 - r.top;
    const ghost = card.cloneNode(true);
    ghost.classList.add(GHOST_CLASS); ghost.classList.remove(PLACEHOLDER_CLASS);
    for (const el of [ghost, ...ghost.querySelectorAll("[data-tip], [id]")]) { el.removeAttribute("data-tip"); el.removeAttribute("id"); }
    ghost.setAttribute("aria-hidden", "true");
    Object.assign(ghost.style, { width: `${r.width}px`, height: `${r.height}px`, transformOrigin: `${grabX}px ${grabY}px` });
    const bar = doc.createElement("div"); bar.className = BAR_CLASS; bar.setAttribute("aria-hidden", "true");
    // v1.2.20: hit-test only the cards of the grabbed card's own section (Quota models vs Budget, BYOK & Local)
    const scope = (group && card.closest(group)) || box;
    drag = { pointerId: press.pointerId, id: press.id, card, scope, ghost, bar, grabX, grabY, rects: measureCards(scope, selector), dirty: false, slot: null, barH: -1, barW: -1 };
    press = null;
    try { card.setPointerCapture?.(drag.pointerId); } catch { /* synthetic pointer */ }
    card.addEventListener("lostpointercapture", lost);
    card.classList.add(PLACEHOLDER_CLASS);
    doc.body.classList.add(DRAG_BODY_CLASS);
    doc.body.append(ghost, bar);
    paint();
  }
  function paint() {
    if (!drag) return;
    if (drag.dirty) { drag.rects = measureCards(drag.scope, selector); drag.dirty = false; }
    drag.ghost.style.transform = `translate3d(${x - drag.grabX}px, ${y - drag.grabY}px, 0) ${GHOST_LIFT}`;
    const slot = computeDropSlot(drag.rects, x, y, drag.id, { gap });
    drag.slot = slot;
    const on = !!slot?.changed;
    drag.bar.classList.toggle("on", on);
    if (on) {
      const horiz = !!slot.vertical;
      drag.bar.classList.toggle("horiz", horiz);
      if (horiz) {
        drag.bar.style.transform = `translate3d(${Math.round(slot.barX)}px, ${Math.round(slot.barTop - 1.5)}px, 0)`;
        const w = Math.round(slot.barWidth);
        if (w !== drag.barW) { drag.bar.style.width = `${w}px`; drag.barW = w; }
        if (drag.barH !== 3) { drag.bar.style.height = "3px"; drag.barH = 3; }
      } else {
        drag.bar.style.transform = `translate3d(${Math.round(slot.barX - 1.5)}px, ${Math.round(slot.barTop)}px, 0)`;
        if (drag.barW !== -1) { drag.bar.style.width = ""; drag.barW = -1; }
        const h = Math.round(slot.barHeight);
        if (h !== drag.barH) { drag.bar.style.height = `${h}px`; drag.barH = h; }
      }
    }
  }
  function dirty() { if (drag) { drag.dirty = true; frame.schedule(); } }
  function up(e) {
    if (drag && e.pointerId === drag.pointerId) {
      e.stopPropagation(); e.preventDefault();
      x = e.clientX; y = e.clientY;
      if (drag.dirty) drag.rects = measureCards(drag.scope, selector);
      return end(false, computeDropSlot(drag.rects, x, y, drag.id, { gap }));
    }
    if (press && e.pointerId === press.pointerId) end(true);
  }
  function lost() { end(true); }
  function otherButton(e) {
    if (e.button !== 0) {
      if (drag) {
        e.preventDefault(); e.stopPropagation();
        if (e.button === 2) suppressNextContextMenu();
      }
      end(true);
    }
  }
  /** A right-click cancel must not pop the app / browser context menu over the card that just dropped back. */
  function suppressNextContextMenu() {
    const stop = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    win.addEventListener("contextmenu", stop, { capture: true, once: true });
    setTimeout(() => win.removeEventListener("contextmenu", stop, { capture: true }), 200);
  }
  function ctx(e) { if (drag) { e.preventDefault(); e.stopPropagation(); } end(true); }
  function key(e) { if (e.key === "Escape" && (drag || press)) { if (drag) { e.preventDefault(); e.stopPropagation(); } end(true); } }
  /** The click that follows a real drag's pointerup must not reach card / grid click handlers. */
  function swallowClick() {
    const stop = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    win.addEventListener("click", stop, true);
    setTimeout(() => win.removeEventListener("click", stop, true), 0);
  }

  function end(cancelled, slot = null) {
    const d = drag; press = null; drag = null;
    listen(false); frame.cancel();
    if (!d) return;
    d.card.removeEventListener("lostpointercapture", lost);
    try { d.card.releasePointerCapture?.(d.pointerId); } catch { /* not captured */ }
    d.ghost.remove(); d.bar.remove();
    d.card.classList.remove(PLACEHOLDER_CLASS);
    for (const c of box.querySelectorAll(`.${PLACEHOLDER_CLASS}`)) c.classList.remove(PLACEHOLDER_CLASS);
    doc.body.classList.remove(DRAG_BODY_CLASS);
    if (!cancelled) swallowClick();
    const dropped = !cancelled && !!slot?.changed;
    if (dropped) { try { onDrop?.({ dragId: d.id, insertBeforeId: slot.insertBeforeId, insertIndex: slot.insertIndex, groupIds: d.rects.map((r) => r.id) }); } catch (err) { console.warn("[model drag] drop", err); } }
    try { onEnd?.({ dropped, cancelled }); } catch (err) { console.warn("[model drag] end", err); }
  }

  box.addEventListener("pointerdown", down);
  return {
    isDragging: () => !!drag,
    cancel: () => end(true),
    destroy() { end(true); box.removeEventListener("pointerdown", down); },
  };
}
