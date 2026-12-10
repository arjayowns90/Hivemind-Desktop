// v1.2.3 Wave 2: Ctrl+K Quick Search / command palette. One instant filter over every thread (imported chats
// included), project, dock panel, Settings tab and action (e.g. "Replay Quick Tour"); arrows + Enter jump, Esc closes. Rebindable in Settings › Keybinds.
// fuzzyScore / rankItems are pure (unit-tested in Node); createQuickSearch builds the modal on demand.

const KIND_ORDER = { thread: 0, project: 1, panel: 2, settings: 3, action: 4 };
export const KIND_LABEL = Object.freeze({ thread: "Thread", project: "Project", panel: "Panel", settings: "Settings", action: "Action" });

/**
 * Score how well `query` matches `text` (higher = better), or null when it does not match. Every space-separated word
 * must match: a substring (earlier and at a word start scores higher) or, failing that, an in-order subsequence.
 */
export function fuzzyScore(query, text) {
  const t = String(text ?? "").toLowerCase();
  const words = String(query ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  let total = 0;
  for (const w of words) {
    const at = t.indexOf(w);
    if (at >= 0) {
      const wordStart = at === 0 || /[\s\-_/.:·(]/.test(t[at - 1]);
      total += 100 - Math.min(at, 60) + (wordStart ? 25 : 0) + (t.length === w.length ? 30 : 0);
      continue;
    }
    // in-order subsequence ("gtt" -> "Git Terminal"): penalise the gaps
    let i = 0; let gaps = 0; let last = -1;
    for (const ch of w) {
      const k = t.indexOf(ch, i);
      if (k < 0) return null;
      if (last >= 0) gaps += k - last - 1;
      last = k; i = k + 1;
    }
    total += Math.max(1, 40 - gaps);
  }
  return total;
}

/** Filter + sort items ({ kind, label, sub?, keywords? }) for a query; an empty query keeps kind order. */
export function rankItems(items, query, limit = 60) {
  const q = String(query ?? "").trim();
  const scored = [];
  items.forEach((it, idx) => {
    const s = q ? Math.max(fuzzyScore(q, it.label) ?? -1, ((fuzzyScore(q, `${it.label} ${it.sub || ""} ${it.keywords || ""}`) ?? -1) - 20)) : 0;
    if (s >= 0) scored.push({ it, s, idx });
  });
  scored.sort((a, b) => b.s - a.s || (KIND_ORDER[a.it.kind] ?? 9) - (KIND_ORDER[b.it.kind] ?? 9) || a.idx - b.idx);
  return scored.slice(0, limit).map((x) => x.it);
}

const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The palette. getItems() -> items with a run() each; it is rebuilt every time the palette opens. */
export function createQuickSearch({ getItems, onError = () => {} }) {
  let back = null; let items = []; let shown = []; let sel = 0;
  function render(q) {
    shown = rankItems(items, q);
    sel = Math.max(0, Math.min(sel, shown.length - 1));
    const list = back.querySelector(".qs-list");
    list.innerHTML = shown.map((it, i) => `<li class="qs-item${i === sel ? " sel" : ""}" data-i="${i}" role="option" aria-selected="${i === sel}"><span class="qs-kind" data-kind="${escH(it.kind)}">${escH(KIND_LABEL[it.kind] || it.kind)}</span><span class="qs-label">${escH(it.label)}</span>${it.sub ? `<span class="qs-sub">${escH(it.sub)}</span>` : ""}</li>`).join("")
      || '<li class="qs-empty">No matches</li>';
    list.querySelector(".qs-item.sel")?.scrollIntoView({ block: "nearest" });
  }
  function pick(i = sel) {
    const it = shown[i]; if (!it) return;
    close();
    try { const r = it.run?.(); if (r && typeof r.catch === "function") r.catch(onError); } catch (e) { onError(e); }
  }
  function open() {
    if (back) { back.querySelector("input").select(); return; }
    try { items = getItems() || []; } catch (e) { onError(e); items = []; }
    sel = 0;
    back = document.createElement("div");
    back.className = "qs-back";
    back.innerHTML = `<div class="qs" role="dialog" aria-label="Quick Search"><div class="qs-in"><span class="qs-ico" aria-hidden="true">⌕</span><input type="text" placeholder="Search threads, projects, panels, settings, actions…" aria-label="Quick Search" autocomplete="off" spellcheck="false"><kbd>Esc</kbd></div><ul class="qs-list" role="listbox"></ul><div class="qs-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>Esc</kbd> close</span></div></div>`;
    document.body.appendChild(back);
    const input = back.querySelector("input");
    input.addEventListener("input", () => { sel = 0; render(input.value); });
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (shown.length) { sel = (sel + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length; render(input.value); } }
      else if (e.key === "Enter") { e.preventDefault(); pick(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    });
    back.addEventListener("mousedown", (e) => { if (e.target === back) close(); });
    back.querySelector(".qs-list").addEventListener("click", (e) => { const li = e.target.closest(".qs-item"); if (li) pick(Number(li.dataset.i)); });
    back.querySelector(".qs-list").addEventListener("mousemove", (e) => {
      const li = e.target.closest(".qs-item"); if (!li || Number(li.dataset.i) === sel) return;
      back.querySelector(".qs-item.sel")?.classList.remove("sel"); sel = Number(li.dataset.i); li.classList.add("sel");
    });
    render("");
    input.focus();
  }
  function close() { if (!back) return; back.remove(); back = null; }
  return { open, close, toggle: () => (back ? close() : open()), get isOpen() { return Boolean(back); } };
}
