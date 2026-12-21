// v2.3 (docs/DESIGN_RULES.md MNU-07): while the Browser is visible, small floating notices (the one-click update card
// and the camera-lens reset pill) move in-flow into the top bar's #tbNotices slot, so they never sit over the native
// Browser stage (which would freeze its video). They move back to <body> as soon as the Browser is hidden.

export const TOP_NOTICE_SELECTORS = Object.freeze([".upd-card", ".lens-pill"]);
export const IN_TOPBAR_CLASS = "in-topbar";

/** Pure: should notices live in the top bar right now? */
export const noticesInTopbar = (body) => body?.dataset?.browserVisible === "1";

export function createTopNoticeDock({ doc = document, slot, selectors = TOP_NOTICE_SELECTORS } = {}) {
  if (!slot || !doc?.body) return { sync() {}, stop() {} };
  const sel = selectors.join(", ");
  function sync() {
    const into = noticesInTopbar(doc.body);
    for (const el of doc.querySelectorAll(sel)) {
      if (into && el.parentElement !== slot) { el.classList.add(IN_TOPBAR_CLASS); slot.appendChild(el); }
      else if (!into && el.parentElement === slot) { el.classList.remove(IN_TOPBAR_CLASS); doc.body.appendChild(el); }
    }
  }
  const mo = new MutationObserver(sync);
  mo.observe(doc.body, { childList: true, attributes: true, attributeFilter: ["data-browser-visible"] });
  sync();
  return { sync, stop() { mo.disconnect(); } };
}
