// v1.3.29 click-anywhere-to-focus: a plain click on empty / non-interactive space inside the Chat pane puts the caret
// in the chat box (focus({ preventScroll: true }) so a scrolled-up history never jumps). It never steals focus from a
// control, a text selection or drag-select, a right / modifier click, or an open menu / modal, and never touches the
// draft text. One pointerdown (capture) + one click listener on the pane — no new surfaces, layers or timers.

/** Anything the user can click, type in, or that owns keyboard focus itself. */
export const INTERACTIVE_SELECTOR = [
  "a", "button", "input", "textarea", "select", "label", "summary", "details > summary", "option", "video", "audio",
  "[contenteditable]:not([contenteditable=\"false\"])", "[role=\"button\"]", "[role=\"link\"]", "[role=\"slider\"]",
  "[role=\"textbox\"]", "[role=\"checkbox\"]", "[role=\"radio\"]", "[role=\"switch\"]", "[role=\"tab\"]", "[role=\"option\"]",
  "[role=\"menuitem\"]", "[role=\"separator\"]", "[tabindex]",
].join(", ");

/** Chat-pane zones with their own click / focus behaviour (history dots, find bar, side preview, popovers, images...). */
export const SKIP_ZONE_SELECTOR = [
  ".turn-scrubber", "[data-edge-guard]", "#chatFind", ".chat-find", ".side-preview", "#composerMenu", ".composer-menu",
  "#contextPop", ".context-pop", "#slashPop", ".slash-pop", ".choice-dock", ".cap-pick-row", ".batch-card-row", ".queue-row", ".msg-edit-form",
  ".cmd-dock", "[data-drag-panel]", ".composer-resize", "[role=\"menu\"]", "[role=\"dialog\"]", "[role=\"listbox\"]",
  "[role=\"tooltip\"]", "img", "svg", "canvas", "[data-href]", ".wcard-h",
].join(", ");

/** Open menus / modals / popovers anywhere in the window: while one is open a click closes it, never focuses the box. */
export const OPEN_OVERLAY_SELECTOR = [
  "#modalBack:not([hidden])", ".modal-overlay", "#lightbox:not([hidden])", "dialog[open]", ".qs-back:not([hidden])",
  "#composerMenu:not([hidden])", "#contextPop:not([hidden])", "#slashPop:not([hidden])", "#projMenu:not([hidden])",
  "#layoutMenu:not([hidden])",
].join(", ");

export const DRAG_SLOP_PX = 4;

/** true when the chat box can take the caret right now (shown, enabled, not swapped out for the voice bar). */
export function composerUsable(composer) {
  if (!composer || composer.isConnected === false) return false;
  if (composer.disabled || composer.readOnly) return false;
  if (composer.closest?.("[hidden], [inert], [data-voice=\"on\"]")) return false;
  if (typeof composer.getClientRects === "function" && composer.getClientRects().length === 0) return false;
  return true;
}

/**
 * Decide one click. Returns "focus" or the reason it was skipped (named so tests can pin each rule).
 * @param {{ event: MouseEvent, pane: Element, composer: HTMLTextAreaElement, down?: {x:number,y:number,blocked:boolean}|null,
 *   selectionText?: string, blocked?: boolean, cursorOf?: (el: Element) => string, doc?: Document }} o
 */
export function clickDecision({ event: e, pane, composer, down = null, selectionText = "", blocked = false, cursorOf = null, doc = null }) {
  if (!e || !pane || !composer) return "missing";
  if (e.defaultPrevented) return "handled";
  if (e.button !== 0) return "button";
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return "modifier";
  if ((e.detail || 0) > 1) return "multi-click";
  if (selectionText && String(selectionText).length > 0) return "selection";
  if (down && (Math.abs((e.clientX ?? 0) - down.x) > DRAG_SLOP_PX || Math.abs((e.clientY ?? 0) - down.y) > DRAG_SLOP_PX)) return "drag";
  if (blocked || down?.blocked) return "overlay";
  if (doc?.querySelector?.(OPEN_OVERLAY_SELECTOR)) return "overlay";
  const t = e.target;
  if (!t || typeof t.closest !== "function" || !pane.contains(t)) return "outside";
  if (t === composer || composer.contains?.(t)) return "composer";
  const hit = t.closest(`${INTERACTIVE_SELECTOR}, ${SKIP_ZONE_SELECTOR}`);
  if (hit && hit !== pane && pane.contains(hit)) return "interactive";
  if (cursorOf && cursorOf(t) === "pointer") return "interactive"; // custom clickable (card headers, chips...)
  if (!composerUsable(composer)) return "composer-unavailable";
  if (doc && doc.activeElement === composer) return "already";
  return "focus";
}

/**
 * Wire the pane. `isBlocked()` adds app state the DOM can't show (Settings / context menu / Quick Search open).
 * Returns a dispose function.
 */
export function installChatPaneFocus({ pane, composer, isBlocked = () => false, win = globalThis }) {
  if (!pane || !composer) return () => {};
  const doc = pane.ownerDocument || win.document || null;
  let down = null;
  const overlayOpen = () => Boolean(isBlocked()) || Boolean(doc?.querySelector?.(OPEN_OVERLAY_SELECTOR));
  const onDown = (e) => {
    if (e.button !== 0) { down = null; return; }
    // remembered at press time: an outside-click handler may close the menu before the click lands
    down = { x: e.clientX ?? 0, y: e.clientY ?? 0, blocked: overlayOpen() };
  };
  const onClick = (e) => {
    const d = down; down = null;
    const decision = clickDecision({
      event: e, pane, composer, down: d, doc,
      selectionText: win.getSelection?.()?.toString?.() || "",
      blocked: Boolean(isBlocked()),
      cursorOf: (el) => { try { return win.getComputedStyle?.(el)?.cursor || ""; } catch { return ""; } },
    });
    if (decision === "focus") composer.focus({ preventScroll: true });
  };
  pane.addEventListener("pointerdown", onDown, true);
  pane.addEventListener("click", onClick);
  return () => { pane.removeEventListener("pointerdown", onDown, true); pane.removeEventListener("click", onClick); };
}
