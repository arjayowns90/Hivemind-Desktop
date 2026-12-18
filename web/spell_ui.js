// DOM controller for offline spelling suggestions (all editable fields) and live auto-correct (main #composer).
// Zero external dependencies; lazy-loads the dictionary only after the user focuses or right-clicks an editable field.
import { AUTOCORRECT_DELIMITERS, shouldSkipWord, wordAt, wordEndingAt } from "./spell.js";
import { spellMenuItems } from "./menu_items.js";
import { editableTarget } from "./context_menu.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const MIRROR_PROPS = [
  "direction", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "fontStyle", "fontVariant", "fontWeight", "fontStretch", "fontSize", "fontSizeAdjust",
  "lineHeight", "fontFamily", "textAlign", "textTransform", "textIndent", "textDecoration",
  "letterSpacing", "wordSpacing", "tabSize", "overflowWrap", "wordBreak",
];

/** True when `el` is an editable text field where spelling suggestions should appear. */
export function isSpellableField(el) {
  const f = editableTarget(el);
  if (!f) return false;
  if (f.readOnly || f.disabled || f.getAttribute?.("aria-readonly") === "true") return false;
  if (f.tagName === "INPUT" && String(f.getAttribute("type") || "").toLowerCase() === "password") return false;
  // v1.3.26: managed chat boxes turn native WebView2 spellcheck OFF because Hivemind's own checker draws their red
  // underlines (web/spell_underline.js) - they still get Hivemind suggestions. Elsewhere spellcheck="false" opts out.
  if (f.hasAttribute?.("data-hmd-spell")) return true;
  if (f.spellcheck === false || String(f.getAttribute?.("spellcheck") || "").toLowerCase() === "false") return false;
  return true;
}

/**
 * Compute the character index inside a <textarea> or <input> under viewport coordinates (clientX, clientY).
 * Returns -1 when the pointer landed in empty space away from any character, or falls back to selectionStart
 * for keyboard-triggered context menus (clientX === 0 && clientY === 0).
 */
export function caretOffsetFromPoint(field, clientX, clientY, { doc = document, win = window } = {}) {
  if (!field) return -1;
  const val = String(field.value ?? "");
  if (!val) return -1;
  // Keyboard context menu (ContextMenu / Shift+F10) or synthetic event with no coordinates -> use current caret
  if (!clientX && !clientY) return Math.min(val.length, Math.max(0, field.selectionStart ?? 0));

  const fr = field.getBoundingClientRect();
  // Account for CSS zoom on ancestors (.app-root --ui-scale and per-pane style.zoom): mirror lives on body at 1x.
  const rawScaleX = field.offsetWidth > 0 ? fr.width / field.offsetWidth : 1;
  const rawScaleY = field.offsetHeight > 0 ? fr.height / field.offsetHeight : 1;
  const scaleX = Number.isFinite(rawScaleX) && rawScaleX > 0.05 ? rawScaleX : 1;
  const scaleY = Number.isFinite(rawScaleY) && rawScaleY > 0.05 ? rawScaleY : 1;
  const localX = (clientX - fr.left) / scaleX - (field.clientLeft || 0);
  const localY = (clientY - fr.top) / scaleY - (field.clientTop || 0);
  if (localX < -2 || localY < -2) return -1;
  if (field.clientWidth > 0 && localX > field.clientWidth + 2) return -1;
  if (field.clientHeight > 0 && localY > field.clientHeight + 2) return -1;

  let mirror = doc.getElementById("__hmdSpellMirror");
  if (!mirror) {
    mirror = doc.createElement("div");
    mirror.id = "__hmdSpellMirror";
    mirror.setAttribute("aria-hidden", "true");
    mirror.style.cssText = "position:fixed;left:-99999px;top:0;visibility:hidden;pointer-events:none;z-index:-1;";
    doc.body.appendChild(mirror);
  }
  const cs = win.getComputedStyle(field);
  for (const p of MIRROR_PROPS) mirror.style[p] = cs[p];
  const isTextarea = field.tagName === "TEXTAREA";
  mirror.style.boxSizing = "border-box";
  mirror.style.borderWidth = "0px";
  mirror.style.borderStyle = "none";
  mirror.style.overflowX = "hidden";
  mirror.style.overflowY = "hidden";
  mirror.style.whiteSpace = isTextarea ? "pre-wrap" : "pre";
  if (isTextarea) {
    if (!mirror.style.overflowWrap || mirror.style.overflowWrap === "normal") mirror.style.overflowWrap = "break-word";
    // Match exact clientWidth (excludes any active vertical scrollbar so line wraps match 1:1)
    mirror.style.width = field.clientWidth > 0 ? `${field.clientWidth}px` : cs.width;
  } else {
    mirror.style.overflowWrap = "normal";
    mirror.style.width = "auto";
  }
  mirror.style.height = "auto";
  mirror.textContent = val;

  const tn = mirror.firstChild;
  if (!tn || tn.nodeType !== 3) return -1;
  const mr = mirror.getBoundingClientRect();
  const tx = mr.left + localX + (field.scrollLeft || 0);
  const ty = mr.top + localY + (field.scrollTop || 0);

  const range = doc.createRange();
  const rectAt = (idx) => {
    range.setStart(tn, idx);
    range.setEnd(tn, idx + 1);
    return range.getBoundingClientRect();
  };

  let onLine = -1;
  let lineTop = 0;
  let lineBot = 0;

  if (!isTextarea) {
    // Single-line <input>: text is vertically centered inside clientHeight, so skip vertical line search
    onLine = 0;
    const r0 = rectAt(0);
    lineTop = r0.top - 4;
    lineBot = r0.bottom + 4;
  } else {
    // Binary-search for a character on the clicked visual line (handles wrapped lines, zero-rect chars & red-underline gaps)
    const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.45;
    const maxLineGap = Math.max(8, lh * 0.55);
    let lo = 0; let hi = val.length - 1;
    let bestIdx = -1; let bestDist = Infinity;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      let probe = mid;
      let r = rectAt(probe);
      if (!r.width && !r.height) {
        // Outward search inside [lo, hi] for a measurable char without discarding either half
        let found = -1;
        for (let step = 1; mid - step >= lo || mid + step <= hi; step++) {
          if (mid - step >= lo) {
            const rl = rectAt(mid - step);
            if (rl.width || rl.height) { found = mid - step; r = rl; break; }
          }
          if (mid + step <= hi) {
            const rr = rectAt(mid + step);
            if (rr.width || rr.height) { found = mid + step; r = rr; break; }
          }
        }
        if (found < 0) break;
        probe = found;
      }
      if (ty < r.top - 2) {
        const d = r.top - ty;
        if (d < bestDist) { bestDist = d; bestIdx = probe; }
        hi = probe - 1;
      } else if (ty > r.bottom + 2) {
        const d = ty - r.bottom;
        if (d < bestDist) { bestDist = d; bestIdx = probe; }
        lo = probe + 1;
      } else {
        onLine = probe;
        break;
      }
    }
    if (onLine < 0 && bestIdx >= 0 && bestDist <= maxLineGap) onLine = bestIdx;
    if (onLine < 0) return -1;
    const lr = rectAt(onLine);
    lineTop = lr.top - 2;
    lineBot = lr.bottom + 2;
  }

  // Locate the exact character hit along that visual line (allowing tiny subpixel kerning gaps, never far empty space)
  let hit = -1;
  const lineRect = rectAt(onLine);
  if (tx >= lineRect.left - 2 && tx <= lineRect.right + 2) {
    hit = onLine;
  } else {
    let nearIdx = -1; let nearDist = Infinity;
    const consider = (idx, r) => {
      if (!r.width && !r.height) return false;
      if (tx >= r.left - 2 && tx <= r.right + 2) { hit = idx; return true; }
      const d = tx < r.left ? r.left - tx : tx - r.right;
      if (d < nearDist) { nearDist = d; nearIdx = idx; }
      return false;
    };
    consider(onLine, lineRect);
    if (hit < 0 && tx < lineRect.left) {
      for (let i = onLine - 1; i >= 0; i--) {
        if (val[i] === "\n") break;
        const r = rectAt(i);
        if (isTextarea && (r.bottom < lineTop || r.top > lineBot)) break;
        if (consider(i, r)) break;
        if (r.right < tx - 6) break;
      }
    } else if (hit < 0) {
      for (let i = onLine + 1; i < val.length; i++) {
        if (val[i] === "\n") break;
        const r = rectAt(i);
        if (isTextarea && (r.bottom < lineTop || r.top > lineBot)) break;
        if (consider(i, r)) break;
        if (r.left > tx + 6) break;
      }
    }
    if (hit < 0 && nearIdx >= 0 && nearDist <= 4) hit = nearIdx;
  }

  if (hit < 0) return -1;
  // If the user explicitly selected a single word and right-clicked inside that selection, honour the selection start
  try {
    const a = field.selectionStart; const b = field.selectionEnd;
    if (a != null && b != null && b > a && b - a <= 64 && hit >= a && hit <= b && !/\s/.test(val.slice(a, b))) return a;
  } catch { /* input type without selection API */ }
  return hit;
}

/** Replace [start, end] inside an <input>/<textarea> via execCommand("insertText") so native Ctrl+Z undo keeps working. */
export function replaceRangeWithUndo(field, start, end, replacement, caretAfter = null, { doc = document } = {}) {
  if (!field?.isConnected) return false;
  try { field.focus({ preventScroll: true }); } catch { /* gone */ }
  field.setSelectionRange(start, end);
  let ok = false;
  try { ok = doc.execCommand("insertText", false, replacement); } catch { ok = false; }
  if (!ok) {
    field.setRangeText(replacement, start, end, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const pos = caretAfter != null ? caretAfter : start + replacement.length;
  try { field.setSelectionRange(pos, pos); } catch { /* gone */ }
  return ok;
}

/**
 * Create the UI spelling controller:
 *  - Lazy-loads `engine` on first editable focus / right-click (0 ms app boot cost)
 *  - Builds spelling suggestions + Add to dictionary + Ignore for `editMenu` on ANY editable field
 *  - Runs conservative live auto-correct on `#composer` with 1-key Ctrl+Z / Backspace / clickable Undo hint
 *  - Learns typo -> correction from right-click suggestion picks (`onLearnCorrection` persists the pair)
 */
export function createSpellController({
  engine,
  composer = null,
  undoRow = null,
  isAutoCorrectEnabled = () => true,
  onAddWord = null,
  onLearnCorrection = null,
  onOpenMenuRefresh = null,
  undoHideMs = 6000,
  doc = document,
  win = window,
} = {}) {
  let lastCtxEvent = null;
  let isComposing = false;
  let suppressInput = false;
  let prevVal = composer ? composer.value : "";
  let pendingPaste = null; // { start, prevLen }
  let pastedRanges = []; // Array<[start, end]> inside #composer
  let lastFix = null; // { start, original, fixed, delim, caretAfter, beforeText, immediate, timer }

  // Lazy-load dictionary on first focus or right-click in any spellable field (never at boot)
  doc.addEventListener("focusin", (e) => { if (isSpellableField(e.target)) engine.ensureLoaded().catch(() => {}); }, true);
  doc.addEventListener("pointerdown", (e) => { if (e.button === 2 && isSpellableField(e.target)) engine.ensureLoaded().catch(() => {}); }, true);
  doc.addEventListener("contextmenu", (e) => {
    lastCtxEvent = { target: e.target, clientX: e.clientX, clientY: e.clientY };
  }, true);

  function clearUndoTimer() {
    if (lastFix?.timer) { clearTimeout(lastFix.timer); lastFix.timer = null; }
  }
  function hideUndoHint() {
    clearUndoTimer();
    lastFix = null;
    if (undoRow) { undoRow.hidden = true; undoRow.innerHTML = ""; }
  }
  function showUndoHint(fix) {
    if (!undoRow) return;
    const textHtml = fix.kind === "external"
      ? esc(fix.label || "Grammar fixed")
      : `Corrected <b>${esc(fix.original)}</b> → <b>${esc(fix.fixed)}</b>`;
    undoRow.innerHTML = `<span class="spell-undo-chip"><span class="su-text">${textHtml}</span><button type="button" class="spell-undo-btn" data-spell-undo>Undo</button></span>`;
    undoRow.hidden = false;
    clearUndoTimer();
    fix.timer = setTimeout(() => { if (lastFix === fix) hideUndoHint(); }, undoHideMs);
  }
  if (undoRow) {
    undoRow.addEventListener("click", (e) => {
      if (e.target.closest("[data-spell-undo]")) {
        e.preventDefault();
        undoLastFix({ viaKey: false });
      }
    });
  }

  function shiftPastedRanges(editAt, delta) {
    if (!pastedRanges.length || !delta) return;
    const next = [];
    for (const [a, b] of pastedRanges) {
      if (b <= editAt) { next.push([a, b]); continue; }
      if (a >= editAt) {
        const na = Math.max(0, a + delta);
        const nb = Math.max(na, b + delta);
        if (nb > na) next.push([na, nb]);
        continue;
      }
      // Edit occurred inside a pasted range: shrink/expand end
      const nb = Math.max(a, b + delta);
      if (nb > a) next.push([a, nb]);
    }
    pastedRanges = next;
  }

  function overlapsPaste(start, end) {
    for (const [a, b] of pastedRanges) {
      if (start < b && end > a) return true;
    }
    return false;
  }

  // ---- (A) Right-click menu spelling items for ANY editable field
  function spellTargetFor(field, evt) {
    if (!isSpellableField(field)) return null;
    if (field.tagName === "INPUT" || field.tagName === "TEXTAREA") {
      const val = String(field.value ?? "");
      const hasEvt = evt && field.contains(evt.target);
      const offset = hasEvt
        ? caretOffsetFromPoint(field, evt.clientX, evt.clientY, { doc, win })
        : (field.selectionStart ?? 0);
      if (offset < 0) return null;
      const w = wordAt(val, offset);
      if (!w) return null;
      if (shouldSkipWord(val, w.start, w.end, { forAutoCorrect: false })) return null;
      if (engine.isKnown(w.word)) return null;
      return { kind: "value", field, ...w };
    }
    // contenteditable
    try {
      let range = null;
      if (evt && (evt.clientX || evt.clientY) && typeof doc.caretRangeFromPoint === "function") {
        range = doc.caretRangeFromPoint(evt.clientX, evt.clientY);
      }
      if (!range) {
        const sel = win.getSelection?.();
        if (sel && sel.rangeCount > 0) range = sel.getRangeAt(0);
      }
      const node = range?.startContainer;
      if (!node || node.nodeType !== 3 || !field.contains(node)) return null;
      const val = node.nodeValue || "";
      const w = wordAt(val, range.startOffset);
      if (!w) return null;
      if (shouldSkipWord(val, w.start, w.end, { forAutoCorrect: false })) return null;
      if (engine.isKnown(w.word)) return null;
      return { kind: "textnode", field, node, ...w };
    } catch { return null; }
  }

  function applyMenuReplacement(info, replacement) {
    if (info.kind === "value") {
      if (!info.field?.isConnected) return;
      if (info.field === composer) suppressInput = true;
      try {
        replaceRangeWithUndo(info.field, info.start, info.end, replacement, info.start + replacement.length, { doc });
        if (info.field === composer) {
          shiftPastedRanges(info.end, replacement.length - (info.end - info.start));
          prevVal = composer.value;
          hideUndoHint();
        }
      } finally {
        if (info.field === composer) suppressInput = false;
      }
      return;
    }
    if (info.kind === "textnode" && info.node?.isConnected) {
      try {
        info.field.focus({ preventScroll: true });
        const r = doc.createRange();
        r.setStart(info.node, info.start);
        r.setEnd(info.node, info.end);
        const sel = win.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        if (!doc.execCommand("insertText", false, replacement)) {
          info.node.replaceData(info.start, info.end - info.start, replacement);
        }
      } catch { /* node detached */ }
    }
  }

  function prepareForMenu(target, evt = null, { timeoutMs = 400 } = {}) {
    if (evt && (evt.clientX || evt.clientY || evt.target)) {
      lastCtxEvent = { target: evt.target || target, clientX: evt.clientX || 0, clientY: evt.clientY || 0 };
    }
    if (engine.isLoaded()) return null;
    const field = editableTarget(target);
    if (!field || !isSpellableField(field)) return null;
    const hasText = (field.tagName === "INPUT" || field.tagName === "TEXTAREA")
      ? Boolean(String(field.value || "").trim())
      : Boolean(String(field.textContent || "").trim());
    if (!hasText) return null;
    return Promise.race([
      engine.ensureLoaded().catch(() => {}),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  function menuItems(st, explicitEvt = null) {
    if (!st?.editable || st.readOnly || !isSpellableField(st.field)) return [];
    const rawEvt = explicitEvt && (explicitEvt.clientX || explicitEvt.clientY || explicitEvt.target) ? explicitEvt : lastCtxEvent;
    const evt = rawEvt && (!rawEvt.target || st.field.contains(rawEvt.target)) ? rawEvt : null;
    if (!engine.isLoaded()) {
      const target = st.field;
      const snapEvt = evt ? { target: evt.target || st.field, clientX: evt.clientX, clientY: evt.clientY } : null;
      engine.ensureLoaded().then(() => onOpenMenuRefresh?.(target, snapEvt)).catch(() => {});
      return [];
    }
    const info = spellTargetFor(st.field, evt);
    if (!info) return [];
    const suggestions = engine.suggest(info.word, 5);
    return spellMenuItems({ ...info, suggestions }, {
      replaceSpell: (it, sug) => {
        applyMenuReplacement(it, sug);
        // Learn the pick so live auto-correct fixes this typo next time (new or changed pairs only)
        const pair = engine.learnCorrection?.(it.word, sug);
        if (pair) onLearnCorrection?.(pair.typo, pair.correction);
      },
      addSpellWord: (word) => {
        if (engine.addWord(word)) onAddWord?.(word);
      },
      ignoreSpellWord: (word) => {
        engine.ignoreWord(word);
      },
    });
  }

  // ---- (B) Live auto-correct + 1-key undo in #composer
  function maybeCorrectBefore(wordEnd, delim, { showHint = true } = {}) {
    if (!composer || !isAutoCorrectEnabled() || isComposing || !engine.isLoaded()) return false;
    const val = composer.value;
    const w = wordEndingAt(val, wordEnd);
    if (!w) return false;
    if (overlapsPaste(w.start, w.end)) return false;
    const res = engine.autoCorrect(w.word, val, w.start, w.end);
    if (!res || res.replacement === w.word) return false;

    const beforeText = val;
    const newCaret = w.start + res.replacement.length + delim.length;
    suppressInput = true;
    try {
      replaceRangeWithUndo(composer, w.start, w.end, res.replacement, newCaret, { doc });
      shiftPastedRanges(w.end, res.replacement.length - w.word.length);
      prevVal = composer.value;
    } finally {
      suppressInput = false;
    }
    // Notify listeners (autosizeComposer / renderGhost) without inputType so auto-correct never recurses
    composer.dispatchEvent(new Event("input"));

    const fix = {
      start: w.start,
      original: w.word,
      fixed: res.replacement,
      delim,
      caretAfter: newCaret,
      beforeText,
      immediate: showHint, // v1.2.31: a silent (pre-send) fix never arms the Backspace undo
      timer: null,
    };
    lastFix = fix;
    if (showHint) showUndoHint(fix);
    return true;
  }

  function undoLastFix({ viaKey = false } = {}) {
    const fix = lastFix;
    if (!fix || !composer) return false;
    const val = composer.value;
    if (val.slice(fix.start, fix.start + fix.fixed.length) !== fix.fixed) {
      hideUndoHint();
      return false;
    }
    hideUndoHint();
    if (fix.kind !== "external") engine.markRestored(fix.original);

    const expectedCaret = fix.restoreCaret != null ? fix.restoreCaret : fix.start + fix.original.length + fix.delim.length;
    suppressInput = true;
    try {
      if (viaKey) {
        // Prefer popping the native browser undo entry so subsequent Ctrl+Z undoes earlier typing cleanly
        let undoneCleanly = false;
        try {
          if (doc.execCommand("undo") && composer.value === fix.beforeText) {
            composer.setSelectionRange(expectedCaret, expectedCaret);
            undoneCleanly = true;
          }
        } catch { undoneCleanly = false; }
        if (!undoneCleanly) {
          // Restore exact text if native undo coalesced or was unavailable
          const cur = composer.value;
          if (cur.slice(fix.start, fix.start + fix.fixed.length) === fix.fixed) {
            replaceRangeWithUndo(composer, fix.start, fix.start + fix.fixed.length, fix.original, expectedCaret, { doc });
          } else {
            replaceRangeWithUndo(composer, 0, cur.length, fix.beforeText, expectedCaret, { doc });
          }
        }
      } else {
        const curCaret = composer.selectionStart ?? val.length;
        const delta = fix.original.length - fix.fixed.length;
        const nextCaret = curCaret >= fix.start + fix.fixed.length ? curCaret + delta : curCaret;
        replaceRangeWithUndo(composer, fix.start, fix.start + fix.fixed.length, fix.original, Math.max(0, nextCaret), { doc });
      }
      prevVal = composer.value;
    } finally {
      suppressInput = false;
    }
    composer.dispatchEvent(new Event("input"));
    return true;
  }

  function applyExternalFix({ start, end, replacement, caretAfter = null, restoreCaret = null, label = "Grammar fixed", showHint = true } = {}) {
    if (!composer) return false;
    const beforeText = composer.value;
    const a = Math.max(0, Math.min(beforeText.length, start));
    const b = Math.max(a, Math.min(beforeText.length, end));
    const original = beforeText.slice(a, b);
    const fixed = String(replacement ?? "");
    const nextCaret = caretAfter != null ? caretAfter : a + fixed.length;
    suppressInput = true;
    try {
      replaceRangeWithUndo(composer, a, b, fixed, nextCaret, { doc });
      shiftPastedRanges(b, fixed.length - (b - a));
      prevVal = composer.value;
    } finally {
      suppressInput = false;
    }
    composer.dispatchEvent(new Event("input"));

    const fix = {
      kind: "external",
      label,
      start: a,
      original,
      fixed,
      delim: "",
      caretAfter: nextCaret,
      restoreCaret: restoreCaret != null ? restoreCaret : b,
      beforeText,
      immediate: showHint, // v1.2.31: a silent (pre-send) fix never arms the Backspace undo
      timer: null,
    };
    lastFix = fix;
    if (showHint) showUndoHint(fix);
    return true;
  }

  function flushBeforeSend() {
    if (!composer || !isAutoCorrectEnabled() || isComposing || !engine.isLoaded()) return false;
    if (!composer.value || composer.selectionStart !== composer.selectionEnd) return false;
    return maybeCorrectBefore(composer.selectionStart, "", { showHint: false });
  }

  function resetComposer() {
    pastedRanges = [];
    pendingPaste = null;
    prevVal = composer ? composer.value : "";
    hideUndoHint();
  }

  if (composer) {
    composer.addEventListener("hmd:composer-reset", resetComposer); // v1.2.31: thread switch (app.js switchDraft)
    composer.addEventListener("compositionstart", () => { isComposing = true; });
    composer.addEventListener("compositionend", () => { isComposing = false; });

    composer.addEventListener("paste", () => {
      pendingPaste = { start: composer.selectionStart ?? composer.value.length, prevLen: composer.value.length };
      if (lastFix) lastFix.immediate = false;
    });

    composer.addEventListener("beforeinput", (e) => {
      if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop") {
        pendingPaste = { start: composer.selectionStart ?? composer.value.length, prevLen: composer.value.length };
        if (lastFix) lastFix.immediate = false;
      }
    });

    composer.addEventListener("mousedown", () => {
      if (lastFix) lastFix.immediate = false;
    });

    composer.addEventListener("keydown", (e) => {
      if (!lastFix?.immediate) return;
      const val = composer.value;
      const stillAligned = composer.selectionStart === lastFix.caretAfter
        && composer.selectionEnd === lastFix.caretAfter
        && val.slice(lastFix.start, lastFix.start + lastFix.fixed.length) === lastFix.fixed;
      if (!stillAligned) { lastFix.immediate = false; return; }

      const isCtrlZ = (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && String(e.key || "").toLowerCase() === "z";
      const isBackspace = lastFix.kind !== "external" && e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
      if (isCtrlZ || isBackspace) {
        e.preventDefault();
        e.stopPropagation();
        undoLastFix({ viaKey: true });
        return;
      }
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Delete", "Escape"].includes(e.key)) {
        lastFix.immediate = false;
      }
    });

    composer.addEventListener("input", (e) => {
      if (suppressInput) return;
      const curVal = composer.value;
      const delta = curVal.length - prevVal.length;
      const caret = composer.selectionStart ?? curVal.length;

      // Track pasted / dropped spans so auto-correct NEVER modifies pasted text
      if (e.inputType === "insertFromPaste" || e.inputType === "insertFromDrop" || pendingPaste) {
        const pStart = pendingPaste ? pendingPaste.start : Math.max(0, caret - Math.max(0, delta));
        const pEnd = Math.max(pStart, caret);
        shiftPastedRanges(pStart, delta);
        if (pEnd > pStart) pastedRanges.push([pStart, pEnd]);
        pendingPaste = null;
        prevVal = curVal;
        if (lastFix) lastFix.immediate = false;
        return;
      }

      if (!curVal) {
        pastedRanges = [];
        hideUndoHint();
        prevVal = "";
        return;
      }

      // Shift any existing pasted ranges around normal typing / deletion
      const editAt = delta >= 0 ? Math.max(0, caret - delta) : caret;
      shiftPastedRanges(editAt, delta);
      prevVal = curVal;

      if (lastFix?.immediate) lastFix.immediate = false;
      // Hide clickable Undo hint if the corrected word itself was edited away
      if (lastFix && curVal.slice(lastFix.start, lastFix.start + lastFix.fixed.length) !== lastFix.fixed) {
        hideUndoHint();
      }

      if (!isAutoCorrectEnabled() || isComposing || !engine.isLoaded()) return;
      if (composer.selectionStart !== composer.selectionEnd) return;

      const isSingleDelim = e.inputType === "insertText" && typeof e.data === "string" && e.data.length === 1 && AUTOCORRECT_DELIMITERS.has(e.data);
      const isLineBreak = e.inputType === "insertLineBreak";
      if (!isSingleDelim && !isLineBreak) return;
      if (caret < 2) return;
      const delim = curVal[caret - 1];
      if (!AUTOCORRECT_DELIMITERS.has(delim)) return;

      maybeCorrectBefore(caret - 1, delim, { showHint: true });
    });
  }

  return {
    prepareForMenu,
    menuItems,
    applyExternalFix,
    flushBeforeSend,
    undoLastFix,
    resetComposer,
    get lastFix() { return lastFix ? { original: lastFix.original, fixed: lastFix.fixed, start: lastFix.start, immediate: lastFix.immediate, kind: lastFix.kind || "spell" } : null; },
  };
}
