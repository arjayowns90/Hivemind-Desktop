// v1.3.26 Unified spellcheck: Hivemind's own offline checker (web/spell.js) draws the red wavy underlines in the chat
// boxes, and WebView2's native spellcheck is switched OFF there (spellcheck="false"), so the two checkers can never
// disagree or double-underline. "Add to dictionary", "Ignore", a picked suggestion, auto-correct and the Settings switch
// all clear the squiggles at once, because every redraw reads engine.isKnown() and the engine announces each change.
//
// GPU rule (docs/DESIGN_RULES.md section 0): each box gets ONE plain absolutely-positioned <div> sibling inside the same
// host DOM. No new window or surface, no will-change / backdrop-filter / transform layer hints, pointer-events: none.
import { shouldSkipWord } from "./spell.js";

/** Attribute that marks a box as managed by Hivemind's spellchecker (native WebView2 spellcheck is off there). */
export const MANAGED_ATTR = "data-hmd-spell";
export const LAYER_CLASS = "spell-marks";
export const MARK_CLASS = "spell-err";

// Typography + box props copied from the textarea so every glyph lands on the exact same pixel.
export const LAYER_TEXT_PROPS = Object.freeze([
  "direction", "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontSizeAdjust", "fontFamily",
  "fontKerning", "fontFeatureSettings", "fontVariationSettings", "textRendering", "lineHeight", "textAlign",
  "textTransform", "textIndent", "letterSpacing", "wordSpacing", "tabSize", "whiteSpace", "overflowWrap", "wordBreak",
  "hyphens", "paddingTop", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
]);

// Same word characters + quote trimming as wordAt() in spell.js, so the underline and the right-click menu agree.
const WORD_RE = /[A-Za-z'’]+/g;
const isQuote = (c) => c === "'" || c === "’";
const WORD_TAIL_RE = /[A-Za-z'’]$/;
const NAV_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Escape", "Enter", "Tab"]);
// Very long pastes are still fully usable; we simply stop underlining past this size to keep every keystroke instant.
export const MAX_CHECK_CHARS = 50000;

/**
 * Misspelled word ranges inside `text`, by Hivemind's own checker.
 * `skipAt`: caret offset of the word still being typed (never flagged mid-word); -1 = none.
 * Returns [] until the dictionary is loaded, so nothing is ever flagged by guesswork.
 */
export function misspelledRanges(text, engine, { skipAt = -1 } = {}) {
  const s = String(text ?? "");
  if (!s || s.length > MAX_CHECK_CHARS || !engine?.isLoaded?.()) return [];
  const out = [];
  WORD_RE.lastIndex = 0;
  let m;
  while ((m = WORD_RE.exec(s))) {
    let start = m.index;
    let end = start + m[0].length;
    while (start < end && isQuote(s[start])) start++;
    while (end > start && isQuote(s[end - 1])) end--;
    if (end <= start) continue;
    if (skipAt >= 0 && skipAt === end) continue;
    const word = s.slice(start, end);
    // isKnown first: most words are known, so the costlier skip rules only run on real candidates
    if (engine.isKnown(word)) continue;
    if (shouldSkipWord(s, start, end, { forAutoCorrect: false })) continue;
    out.push({ start, end, word });
  }
  return out;
}

/** Fill `layer` with the text as transparent runs + <span class="spell-err"> marks (DOM nodes only, never innerHTML). */
export function paintMarks(layer, text, ranges, doc = layer.ownerDocument) {
  const s = String(text ?? "");
  const frag = doc.createDocumentFragment();
  let at = 0;
  for (const r of ranges) {
    if (r.start > at) frag.appendChild(doc.createTextNode(s.slice(at, r.start)));
    const span = doc.createElement("span");
    span.className = MARK_CLASS;
    span.textContent = s.slice(r.start, r.end);
    frag.appendChild(span);
    at = r.end;
  }
  // Trailing space: a textarea shows an empty last line after a final "\n"; a div needs a glyph to keep that line.
  frag.appendChild(doc.createTextNode(`${s.slice(at)} `));
  layer.replaceChildren(frag);
}

/**
 * Create the underline controller. `engine` = createSpellEngine(); `isEnabled()` = Settings "Underline misspelled words".
 * attach(field) is idempotent; detached boxes are pruned automatically (chat re-renders recreate the edit box).
 */
export function createSpellUnderlines({ engine, isEnabled = () => true, doc = document, win = window } = {}) {
  const states = new Map(); // field -> state
  const RO = win.ResizeObserver;
  const ro = RO ? new RO((entries) => {
    for (const en of entries) {
      for (const st of states.values()) if (st.field === en.target || st.parent === en.target) syncBox(st);
    }
  }) : null;
  let lastEnabled = null;

  function syncBox(st) {
    const { field: f, layer: o } = st;
    if (o.hidden || !f.isConnected) return;
    const cs = win.getComputedStyle(f);
    for (const p of LAYER_TEXT_PROPS) o.style[p] = cs[p];
    const px = (v) => parseFloat(v) || 0;
    const bl = px(cs.borderLeftWidth); const br = px(cs.borderRightWidth);
    const bt = px(cs.borderTopWidth); const bb = px(cs.borderBottomWidth);
    // A visible scrollbar narrows the textarea's text box: widen the right/bottom padding by the gutter it takes.
    const gutterX = Math.max(0, f.offsetWidth - f.clientWidth - bl - br);
    const gutterY = Math.max(0, f.offsetHeight - f.clientHeight - bt - bb);
    o.style.paddingRight = `${px(cs.paddingRight) + gutterX}px`;
    o.style.paddingBottom = `${px(cs.paddingBottom) + gutterY}px`;
    o.style.left = `${f.offsetLeft}px`;
    o.style.top = `${f.offsetTop}px`;
    o.style.width = `${f.offsetWidth}px`;
    o.style.height = `${f.offsetHeight}px`;
    syncScroll(st);
  }

  function syncScroll(st) {
    if (st.layer.hidden) return;
    if (st.layer.scrollTop !== st.field.scrollTop) st.layer.scrollTop = st.field.scrollTop;
    if (st.layer.scrollLeft !== st.field.scrollLeft) st.layer.scrollLeft = st.field.scrollLeft;
  }

  function clear(st) {
    st.key = "";
    if (!st.layer.hidden) st.layer.hidden = true;
    if (st.layer.firstChild) st.layer.replaceChildren();
  }

  function render(st) {
    const f = st.field;
    if (!f.isConnected) { detach(f); return; }
    if (!isEnabled() || f.readOnly || f.disabled || !engine.isLoaded()) { clear(st); return; }
    const text = String(f.value ?? "");
    const focused = doc.activeElement === f;
    const skipAt = st.typing && focused && f.selectionStart === f.selectionEnd ? f.selectionStart : -1;
    const key = `${engine.version}\u0000${skipAt}\u0000${text}`;
    if (key === st.key) { syncBox(st); return; }
    st.key = key;
    const ranges = misspelledRanges(text, engine, { skipAt });
    st.ranges = ranges;
    if (!ranges.length) { clear(st); st.key = key; return; }
    paintMarks(st.layer, text, ranges, doc);
    if (st.layer.hidden) st.layer.hidden = false;
    syncBox(st);
  }

  function prune() {
    for (const f of [...states.keys()]) if (!f.isConnected) detach(f);
  }

  function attach(field) {
    if (!field || field.tagName !== "TEXTAREA") return null;
    prune();
    const have = states.get(field);
    if (have) { render(have); return have.layer; }
    // Native WebView2 spellcheck OFF: Hivemind's checker is the only one drawing on this box.
    field.spellcheck = false;
    field.setAttribute("spellcheck", "false");
    if (!field.hasAttribute(MANAGED_ATTR)) field.setAttribute(MANAGED_ATTR, "");
    const layer = doc.createElement("div");
    layer.className = LAYER_CLASS;
    layer.setAttribute("aria-hidden", "true");
    layer.hidden = true;
    field.insertAdjacentElement("afterend", layer);
    const st = { field, layer, parent: field.parentElement, key: "", ranges: [], typing: false, off: [] };
    const on = (type, fn, opts) => { field.addEventListener(type, fn, opts); st.off.push(() => field.removeEventListener(type, fn, opts)); };
    on("input", (e) => {
      // Only a word still being typed letter-by-letter is spared; paste / delete / auto-correct re-checks everything.
      st.typing = e?.isComposing || (e?.inputType === "insertText" && WORD_TAIL_RE.test(String(e.data || ""))) || e?.inputType === "insertCompositionText";
      render(st);
    });
    on("compositionstart", () => { st.typing = true; });
    on("scroll", () => syncScroll(st), { passive: true });
    on("keydown", (e) => { if (st.typing && NAV_KEYS.has(e.key)) { st.typing = false; queueMicrotask(() => render(st)); } });
    on("pointerdown", () => { if (st.typing) { st.typing = false; queueMicrotask(() => render(st)); } });
    on("blur", () => { st.typing = false; render(st); });
    on("focus", () => render(st));
    hookValue(st);
    states.set(field, st);
    if (ro) { ro.observe(field); if (st.parent) ro.observe(st.parent); }
    render(st);
    return layer;
  }

  // Programmatic writes (send clears the box, draft switch, Tab-accept, voice dictation) fire no "input" event, so the
  // box's own value setter is wrapped: every write - typed or scripted - redraws the marks (one microtask, batched).
  function hookValue(st) {
    const f = st.field;
    const proto = Object.getPrototypeOf(f);
    let desc = null;
    for (let p = proto; p && !desc; p = Object.getPrototypeOf(p)) desc = Object.getOwnPropertyDescriptor(p, "value");
    if (!desc?.set || !desc.get || Object.prototype.hasOwnProperty.call(f, "value")) return;
    let queued = false;
    Object.defineProperty(f, "value", {
      configurable: true,
      enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      set(v) {
        desc.set.call(this, v);
        st.typing = false;
        if (queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; if (states.get(f) === st) render(st); });
      },
    });
    st.off.push(() => { delete f.value; });
  }

  function detach(field) {
    const st = states.get(field);
    if (!st) return;
    states.delete(field);
    for (const off of st.off) off();
    if (ro) {
      ro.unobserve(field);
      if (st.parent && ![...states.values()].some((x) => x.parent === st.parent)) ro.unobserve(st.parent);
    }
    st.layer.remove();
  }

  /** Redraw every managed box (cheap: unchanged text + engine version + switch = geometry sync only). */
  function refresh() {
    const enabled = Boolean(isEnabled());
    if (enabled !== lastEnabled) { lastEnabled = enabled; for (const st of states.values()) st.key = ""; }
    for (const st of [...states.values()]) render(st);
  }

  const unsubscribe = engine.onChange?.(() => { for (const st of states.values()) st.key = ""; refresh(); }) || (() => {});
  const onWinResize = () => { for (const st of states.values()) syncBox(st); };
  win.addEventListener?.("resize", onWinResize);

  /** Attach every `textarea[data-hmd-spell]` under `root` that is not managed yet (+ prune removed boxes). Cheap: no
   *  style reads for boxes already attached, so it is safe to call on every chat render. */
  function scan(root = doc) {
    prune();
    for (const f of root.querySelectorAll?.(`textarea[${MANAGED_ATTR}]`) || []) if (!states.has(f)) attach(f);
  }

  // Boxes built before this controller existed (the main chat box) are picked up straight away.
  scan();

  return {
    attach,
    detach,
    refresh,
    scan,
    /** Underlined ranges currently drawn on `field` (tests / window.__hmd diagnostics). */
    marksFor: (field) => {
      const st = states.get(field);
      return st && !st.layer.hidden ? st.ranges.map((r) => ({ ...r })) : [];
    },
    get size() { return states.size; },
    dispose() {
      unsubscribe();
      win.removeEventListener?.("resize", onWinResize);
      for (const f of [...states.keys()]) detach(f);
      ro?.disconnect();
    },
  };
}
