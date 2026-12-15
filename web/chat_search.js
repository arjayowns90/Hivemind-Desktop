// v1.3.0 In-Thread Chat Ctrl+F Search:
//  - Safe text-node highlighting inside #chatList (NEVER touches innerHTML, NEVER breaks markdown DOM, zero XSS)
//  - Pure keybind guard (shouldHandleChatFind) so Ctrl+F NEVER steals focus from the Browser pane or open modals.

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "IFRAME", "TEXTAREA", "INPUT", "SELECT", "BUTTON", "SVG"]);
const MAX_HIGHLIGHTS = 1000;

/**
 * Pure: should the Chat in-thread Ctrl+F handler intercept this key event?
 * Returns true ONLY when Ctrl/Cmd+F is pressed while Chat is visible, no modal/lightbox/quickSearch is open,
 * the Browser pane is NOT focused, and no other non-Chat dock pane holds focus.
 */
export function shouldHandleChatFind({
  ctrlKey = false, metaKey = false, altKey = false, shiftKey = false, key = "",
  chatVisible = false, browserFocused = false, modalOpen = false, activePaneId = null,
} = {}) {
  if (!(ctrlKey || metaKey) || altKey || shiftKey) return false;
  if (String(key || "").toLowerCase() !== "f") return false;
  if (!chatVisible || modalOpen || browserFocused) return false;
  if (activePaneId && activePaneId !== "chat") return false;
  return true;
}

/** Remove all <mark class="cf-hit"> wrappers inside container and normalize adjacent text nodes. */
export function clearHighlights(container) {
  if (!container) return;
  const marks = container.querySelectorAll("mark.cf-hit");
  const parents = new Set();
  for (const m of marks) {
    const p = m.parentNode;
    if (!p) continue;
    p.replaceChild(m.ownerDocument.createTextNode(m.textContent || ""), m);
    parents.add(p);
  }
  for (const p of parents) {
    try { p.normalize(); } catch { /* ignore */ }
  }
}

/**
 * Safely highlight case-insensitive occurrences of `query` inside text nodes of `container`
 * (scoped to `.msg-body, .wcard-b` when present, else `container`). Returns array of created <mark> elements.
 */
export function highlightMatches(container, query) {
  clearHighlights(container);
  const q = String(query || "").trim();
  if (!container || !q) return [];
  const doc = container.ownerDocument;
  const lowerQ = q.toLowerCase();
  const qLen = q.length;
  const roots = [...container.querySelectorAll(".msg-body, .wcard-b")];
  const targets = roots.length ? roots : [container];
  const marks = [];

  for (const root of targets) {
    const textNodes = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) { textNodes.push(node); return; }
      if (node.nodeType !== 1) return;
      if (SKIP_TAGS.has(node.tagName) || node.classList?.contains("cf-hit")) return;
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    };
    walk(root);

    for (const tn of textNodes) {
      if (marks.length >= MAX_HIGHLIGHTS) break;
      const val = tn.nodeValue || "";
      const lower = val.toLowerCase();
      let idx = lower.indexOf(lowerQ);
      if (idx < 0) continue;
      const frag = doc.createDocumentFragment();
      let pos = 0;
      while (idx >= 0 && marks.length < MAX_HIGHLIGHTS) {
        if (idx > pos) frag.appendChild(doc.createTextNode(val.slice(pos, idx)));
        const mark = doc.createElement("mark");
        mark.className = "cf-hit";
        mark.textContent = val.slice(idx, idx + qLen);
        frag.appendChild(mark);
        marks.push(mark);
        pos = idx + qLen;
        idx = lower.indexOf(lowerQ, pos);
      }
      if (pos < val.length) frag.appendChild(doc.createTextNode(val.slice(pos)));
      tn.parentNode?.replaceChild(frag, tn);
    }
  }
  return marks;
}

/**
 * Wire the floating in-thread search bar (#chatFind) over #chatList.
 */
export function createChatSearch({ bar, list, triggerBtn = null } = {}) {
  if (!bar || !list) {
    return { open() {}, close() {}, refresh() {}, get isOpen() { return false; }, get count() { return 0; } };
  }
  const input = bar.querySelector("[data-cf-input]");
  const countEl = bar.querySelector("[data-cf-count]");
  const prevBtn = bar.querySelector("[data-cf-prev]");
  const nextBtn = bar.querySelector("[data-cf-next]");
  const closeBtn = bar.querySelector("[data-cf-close]");

  let marks = [];
  let cur = -1;
  let opener = null;

  function syncUi({ scroll = false } = {}) {
    const n = marks.length;
    for (let i = 0; i < n; i++) marks[i].classList.toggle("cf-hit-cur", i === cur);
    if (countEl) countEl.textContent = input.value.trim() ? (n ? `${cur + 1} / ${n}` : "0 / 0") : "";
    if (prevBtn) prevBtn.disabled = n === 0;
    if (nextBtn) nextBtn.disabled = n === 0;
    if (scroll && cur >= 0 && marks[cur]) {
      try { marks[cur].scrollIntoView({ block: "center", behavior: "smooth" }); } catch { /* synthetic */ }
    }
  }

  function run({ scroll = true } = {}) {
    marks = highlightMatches(list, input.value);
    cur = marks.length ? Math.max(0, Math.min(cur < 0 ? 0 : cur, marks.length - 1)) : -1;
    syncUi({ scroll });
  }

  function step(delta) {
    if (!marks.length) return;
    cur = (cur + delta + marks.length) % marks.length;
    syncUi({ scroll: true });
  }

  function open() {
    if (bar.hidden) {
      const ae = bar.ownerDocument.activeElement;
      opener = ae && !bar.contains(ae) ? ae : null;
      bar.hidden = false;
    }
    input.focus();
    input.select();
    if (input.value.trim()) run({ scroll: true });
    else syncUi({ scroll: false });
  }

  function close() {
    if (bar.hidden) return;
    bar.hidden = true;
    clearHighlights(list);
    marks = [];
    cur = -1;
    if (countEl) countEl.textContent = "";
    if (opener && opener.isConnected && typeof opener.focus === "function") {
      try { opener.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    opener = null;
  }

  function refresh() {
    if (bar.hidden || !input.value.trim()) return;
    run({ scroll: false });
  }

  input.addEventListener("input", () => { cur = 0; run({ scroll: true }); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  });
  prevBtn?.addEventListener("click", () => step(-1));
  nextBtn?.addEventListener("click", () => step(1));
  closeBtn?.addEventListener("click", () => close());
  triggerBtn?.addEventListener("click", () => (bar.hidden ? open() : close()));

  return {
    open, close, refresh, step,
    get isOpen() { return !bar.hidden; },
    get count() { return marks.length; },
    get activeIndex() { return cur; },
  };
}
