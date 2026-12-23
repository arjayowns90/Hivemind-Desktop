// v2.0.0 Integration Pass 4A: thin, defensive glue between the v2 Phase 2/3 UI modules and the existing panels.
// Every helper is idempotent (WeakMap per host element), a safe no-op on a missing / minimal element, renders only
// through the modules' own escaping builders (plus `esc` for anything built here), never uses inline handlers, and never
// adds a new OS surface or compositor layer (no layer-promoting CSS; panels are plain in-flow DOM).
import { wireRichChat, wrapCollapsible, escHtml } from "./rich_chat.js";
import { kanbanBoardHtml, wireKanbanBoard, deptBadgeColor, validateKanbanMove, KANBAN_COLUMNS } from "./kanban_board.js";
import { createDiffCommentStore, diffCommentRowHtml, diffCommentComposerHtml, diffCommentBarHtml, wireDiffComments } from "./diff_comments.js";
import { aggregateUsageEvents, usageLedgerHtml, wireUsageLedger, rangeSinceMs } from "./usage_ledger.js";

const esc = escHtml;
/** Code / text blocks longer than this many lines fold into a native <details>. */
export const LONG_BLOCK_LINES = 40;

const isEl = (x) => Boolean(x) && typeof x === "object" && typeof x.querySelector === "function" && typeof x.addEventListener === "function";
const NOOP = Object.freeze({ dispose() {}, render() {}, refresh() {} });
const hasCls = (el, c) => Boolean(el?.classList?.contains?.(c));
const lineCount = (text) => {
  const s = String(text ?? "").replace(/\n+$/, "");
  return s ? s.split("\n").length : 0;
};

// ------------------------------------------------------------------ rich chat
const richChats = new WeakMap();

/** Wire rich chat (collapsible folds + preview cards) on the chat list once. Returns the same handle on repeat calls. */
export function attachRichChat(chatEl, { onToggle, onOpenCard } = {}) {
  if (!isEl(chatEl)) return NOOP;
  const existing = richChats.get(chatEl);
  if (existing) return existing;
  const off = wireRichChat(chatEl, {
    onToggle: (info) => { try { onToggle?.(info); } catch { /* host callback must never break the chat */ } },
    onOpenCard: (info) => { try { onOpenCard?.(info); } catch { /* ignore */ } },
  });
  const handle = {
    enhance: () => enhanceLongBlocks(chatEl),
    dispose: () => { off(); richChats.delete(chatEl); },
  };
  richChats.set(chatEl, handle);
  return handle;
}

/**
 * Fold rendered code / text blocks longer than `threshold` lines into a `.rc-fold` <details>. The original node is MOVED
 * (never re-serialized), so markdown markup, copy buttons and listeners stay intact. Skips blocks already inside a fold,
 * live / editable areas and worker cards. Returns how many blocks were wrapped.
 */
export function enhanceLongBlocks(rootEl, { threshold = LONG_BLOCK_LINES } = {}) {
  if (!isEl(rootEl) || typeof rootEl.querySelectorAll !== "function") return 0;
  let wrapped = 0;
  for (const block of [...rootEl.querySelectorAll(".code-block, pre")]) {
    try {
      if (typeof block.closest !== "function") continue;
      if (block.closest(".rc-fold, .wcard, .msg-edit-form, .dc-composer, textarea, [contenteditable]")) continue;
      if (block.tagName === "PRE" && block.closest(".code-block")) continue; // its .code-block wrapper is the unit
      const code = hasCls(block, "code-block") ? (block.querySelector("pre") || block) : block;
      const n = lineCount(code.textContent);
      if (n <= threshold) continue;
      const lang = hasCls(block, "code-block") ? String(block.querySelector(".code-lang")?.textContent || "").trim() : "";
      const shell = wrapCollapsible("", { title: lang ? `${lang} block` : "Long block", lineCount: n, threshold, kind: lang ? "code" : "output", esc });
      if (!shell) continue;
      block.insertAdjacentHTML("beforebegin", shell);
      const fold = block.previousElementSibling;
      const body = fold && hasCls(fold, "rc-fold") ? fold.querySelector(".rc-fold-body") : null;
      if (!body) { if (fold && hasCls(fold, "rc-fold")) fold.remove(); continue; }
      body.appendChild(block);
      wrapped++;
    } catch { /* one odd node must never break the chat render */ }
  }
  return wrapped;
}

// ------------------------------------------------------------------ board: Graph | Kanban
const boards = new WeakMap();
const KANBAN_IDS = new Set(KANBAN_COLUMNS.map((c) => c.id));
const columnLabel = (id) => KANBAN_COLUMNS.find((c) => c.id === String(id || "").toLowerCase())?.label || "its column";

/**
 * Map hive worker records onto Kanban cards (working -> Buzzing, done -> Review, merged -> Done, else Backlog).
 * Worktree metadata (same fields web/bees_panel.js reads): `hasWorktree` is true only for a live, unmerged, undiscarded
 * isolated worktree, so the board knows when Done can run a real merge vs. a plain local-only status change.
 */
export function workersToKanbanCards(workers, { departments = [] } = {}) {
  const depts = new Map((Array.isArray(departments) ? departments : []).filter((d) => d && d.id).map((d) => [d.id, d])); // v2.6.0 Hive Studio
  const col = (w) => {
    const s = String(w?.status || "").toLowerCase();
    if (w?.merged === true || s === "merged" || w?.worktreeMergedAt) return "done";
    if (s === "working" || s === "running") return "buzzing";
    if (s === "done") return "review";
    if (s === "planned" || s === "queued") return "planned";
    return "backlog";
  };
  return (Array.isArray(workers) ? workers : []).filter((w) => w && w.id != null).map((w) => {
    const wt = w.worktree && typeof w.worktree === "object" ? w.worktree : null;
    const worktreeBranch = wt?.branch ? String(wt.branch) : "";
    return {
      id: String(w.id), title: String(w.task || w.name || w.id).slice(0, 200), column: col(w),
      branch: w.branch || worktreeBranch, owner: w.name || w.providerId || "",
      hasWorktree: Boolean(worktreeBranch) && !w.worktreeMergedAt && !w.worktreeRemovedAt,
      worktreeBranch, workerId: String(wt?.ownerId || w.id), projectId: wt?.projectId ? String(wt.projectId) : "",
      ...(depts.has(w.deptId) ? { deptId: String(w.deptId), deptName: String(depts.get(w.deptId).name || ""), deptIcon: String(depts.get(w.deptId).icon || ""), deptColor: deptBadgeColor(w.deptId) } : {}),
    };
  });
}

/** Without a merge handler Kanban is a local board view only: moving cards never merges code or closes branches. */
export const KANBAN_VIEW_ONLY_LABEL = "Board view only — does not merge branches";
/** With a merge handler, only cards that own an unmerged worktree merge (after an explicit confirm). */
export const KANBAN_MERGE_LABEL = "Drag worktree cards to Done to merge (asks first); other cards update board view only.";
export const KANBAN_DONE_CONFIRM_TEXT = "Mark this card Done? This only marks the card Done in the local board view. It does NOT merge code or close any branch.";
/** Plain-text confirm for a real worktree merge (the host's confirm dialog escapes it when rendering). */
export const kanbanMergeConfirmText = (card) => {
  const branch = String(card?.worktreeBranch || card?.branch || `hmd/${card?.workerId || card?.id || ""}`).slice(0, 200);
  return `Merge worktree branch "${branch}" and mark Done? This will run git merge into your project branch.`;
};
const noteHtml = (label) => `<div class="desc" role="note" data-v2-kanban-view-only style="margin:0 12px 6px">${esc(label)}</div>`;
const mergeFailed = (r) => Boolean(r && typeof r === "object" && (r.ok === false || r.conflict || (Array.isArray(r.conflicts) && r.conflicts.length) || r.error));

/**
 * Compact `Graph | Kanban` segmented toggle in the Board header. Defaults to the existing Graph (nothing else changes);
 * Kanban overlays the graph area with kanban_board.js. Moving a card into Done ALWAYS asks `confirm(text)` first.
 * A card with `hasWorktree` + a host `onMergeWorktree(card)` runs the REAL worktree merge (the existing
 * POST /api/projects/:pid/worktrees/:wid/merge route): only a resolved merge moves the card to Done; a throw (409 conflict,
 * dirty tree, bee still working) or `{ ok:false | conflict | conflicts[] | error }` keeps it in its previous column.
 * Every other card gets the honest local-only confirm and only changes the local board view.
 * opts: { getCards(), confirm(text) -> bool | Promise<bool>, onMergeWorktree(card) -> Promise<result>,
 *         notify(text, { error }), onMove({ cardId, toColumn, action, card, merged, result }), onViewChange(view) }
 */
export function attachBoardKanbanToggle(boardEl, opts = {}) {
  if (!isEl(boardEl)) return NOOP;
  const existing = boards.get(boardEl);
  if (existing) return existing;
  const head = boardEl.querySelector(".graph-head");
  const wrap = boardEl.querySelector(".graph-wrap") || head?.parentNode || null;
  if (!head || !isEl(wrap)) return NOOP; // board not built (minimal DOM): leave it alone
  const o = opts && typeof opts === "object" ? opts : {};
  let view = "graph";
  const overrides = new Map(); // optimistic local column moves (cardId -> column)

  head.insertAdjacentHTML("afterbegin", `<div class="v2-board-seg" role="tablist" aria-label="Board view" data-v2-board-toggle>`
    + `<button type="button" role="tab" class="on" data-v2-board-view="graph" aria-selected="true">${esc("Graph")}</button>`
    + `<button type="button" role="tab" data-v2-board-view="kanban" aria-selected="false">${esc("Kanban")}</button></div>`);
  const seg = head.querySelector("[data-v2-board-toggle]");
  const legend = wrap.querySelector(".graph-legend");
  if (legend?.style?.setProperty) legend.style.setProperty("right", "300px"); // keep the legend clear of the wider header
  const host = document.createElement("div");
  host.className = "v2-kanban-host";
  host.setAttribute("data-v2-kanban", "");
  host.setAttribute("style", "position:absolute;inset:0;padding-top:40px;overflow-y:auto;overflow-x:hidden;background:var(--bg);z-index:1");
  host.hidden = true;
  wrap.appendChild(host);

  const cards = () => {
    let list = [];
    try { list = typeof o.getCards === "function" ? o.getCards() : []; } catch { list = []; }
    return (Array.isArray(list) ? list : []).map((c) => (c && overrides.has(String(c.id)) ? { ...c, column: overrides.get(String(c.id)) } : c));
  };
  const canMerge = typeof o.onMergeWorktree === "function";
  const notify = (text, opt) => { try { o.notify?.(text, opt); } catch { /* host toast must never break the board */ } };
  let shown = null; // v2.6.0: a live refresh with the same cards keeps the DOM (and a drag in progress)
  const render = () => {
    if (view !== "kanban") return;
    const html = noteHtml(canMerge ? KANBAN_MERGE_LABEL : KANBAN_VIEW_ONLY_LABEL) + kanbanBoardHtml(cards(), { esc });
    if (html !== shown || !host.innerHTML) { host.innerHTML = html; shown = html; }
  };
  const setView = (next) => {
    const v = next === "kanban" ? "kanban" : "graph";
    if (seg) for (const b of seg.querySelectorAll("[data-v2-board-view]")) {
      const on = b.getAttribute("data-v2-board-view") === v;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
    }
    if (v === view) { render(); return view; }
    view = v;
    host.hidden = v !== "kanban";
    if (v === "kanban") render(); else host.innerHTML = "";
    try { o.onViewChange?.(v); } catch { /* ignore */ }
    return view;
  };
  /** Validate + (for Done) confirm a move. Resolves { moved, reason?, action? }. */
  const requestMove = async (cardId, toColumn) => {
    const id = String(cardId ?? "");
    const card = cards().find((c) => c && String(c.id) === id) || null;
    const v = validateKanbanMove(card, toColumn);
    if (!v.allowed) return { moved: false, reason: v.reason };
    const to = String(toColumn).trim().toLowerCase();
    if (!KANBAN_IDS.has(to)) return { moved: false, reason: "unknown column" };
    const merge = to === "done" && canMerge && card?.hasWorktree === true;
    if (v.requiresConfirm || to === "done") {
      let ok = false;
      const text = merge ? kanbanMergeConfirmText(card) : KANBAN_DONE_CONFIRM_TEXT;
      try { ok = typeof o.confirm === "function" ? Boolean(await o.confirm(text)) : false; } catch { ok = false; }
      if (!ok) return { moved: false, reason: "not confirmed" };
    }
    let result = null;
    if (merge) {
      const branch = String(card.worktreeBranch || card.branch || card.id);
      let err = null;
      try { result = await o.onMergeWorktree(card); } catch (e) { err = e || new Error("merge failed"); }
      if (err || mergeFailed(result)) {
        const why = String(err?.message || result?.error || (result?.conflict || result?.conflicts ? "merge conflict" : "merge failed")).slice(0, 300);
        // Never mark Done and never discard: the card stays in its previous column with its worktree untouched.
        notify(`Merge of "${branch}" failed — card kept in ${columnLabel(card.column)}, nothing discarded: ${why}`, { error: true });
        render();
        return { moved: false, reason: "merge failed", error: why, ...(result ? { result } : {}) };
      }
      notify(result?.nothingToMerge ? `Nothing to merge on "${branch}" — card marked Done` : `Merged "${branch}"${result?.into ? ` into ${String(result.into)}` : ""} — card marked Done`);
    }
    const action = to === "done" ? (merge ? v.action : "mark_done_local") : v.action;
    overrides.set(id, to);
    try { await o.onMove?.({ cardId: id, toColumn: to, action, card, merged: merge, ...(merge ? { result } : {}) }); } catch { /* host side effect failed; keep the view */ }
    render();
    return { moved: true, action, ...(merge ? { merged: true } : {}) };
  };
  const offKanban = wireKanbanBoard(host, { onMoveRequest: ({ cardId, toColumn }) => { requestMove(cardId, toColumn); } });
  const onSeg = (e) => {
    const b = e?.target?.closest?.("[data-v2-board-view]");
    if (!b || !seg?.contains?.(b)) return;
    setView(b.getAttribute("data-v2-board-view"));
  };
  seg?.addEventListener("click", onSeg);
  const handle = {
    view: () => view, setView, render, requestMove,
    dispose: () => { offKanban(); seg?.removeEventListener("click", onSeg); seg?.remove(); host.remove(); boards.delete(boardEl); },
  };
  boards.set(boardEl, handle);
  return handle;
}

// ------------------------------------------------------------------ diff comments
const diffs = new WeakMap();

/** Walk the rendered diff lines (`.dl` spans) -> [{ el, file, line, side, text }] for commentable add / del / context rows. */
export function diffLineTargets(preEl, fallbackFile = "") {
  const out = [];
  if (!isEl(preEl)) return out;
  let file = String(fallbackFile || ""); let oldN = 0; let newN = 0; let inHunk = false;
  for (const el of [...(preEl.children || [])]) {
    if (!hasCls(el, "dl")) continue;
    const text = String(el.textContent ?? "");
    if (hasCls(el, "meta")) {
      const git = /^diff --git a\/.+? b\/(.+)$/.exec(text);
      const plus = /^\+\+\+ b\/(.+)$/.exec(text);
      if (git || plus) { file = (plus || git)[1].trim(); inHunk = false; }
      continue;
    }
    if (hasCls(el, "hunk")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
      if (m) { oldN = Number(m[1]); newN = Number(m[2]); inHunk = true; }
      continue;
    }
    if (!inHunk || !file) continue;
    if (hasCls(el, "add")) { out.push({ el, file, line: newN, side: "new", text: text.slice(1) }); newN++; }
    else if (hasCls(el, "del")) { out.push({ el, file, line: oldN, side: "old", text: text.slice(1) }); oldN++; }
    else { out.push({ el, file, line: newN, side: "new", text: text.slice(1) }); oldN++; newN++; }
  }
  return out;
}

/**
 * Inline review comments on the Diffs view: double-click a diff line to open a composer, saved comments render under
 * their line, and a compact bar (only when comments exist) offers Send to worker / Clear.
 * opts: { store?, storage?, persistKey?, getFile() -> current file | null, onSend(prompt, comments) }
 */
/** v2.2.1 (CTX-02): build a project-scoped localStorage key so per-project drafts/comments never leak across projects. */
export function projectScopedKey(baseKey, projectId) {
  const b = String(baseKey || "").trim();
  const s = String(projectId || "global").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64) || "global";
  return b ? `${b}::${s}` : "";
}

export function attachDiffComments(diffEl, opts = {}) {
  if (!isEl(diffEl)) return NOOP;
  const existing = diffs.get(diffEl);
  if (existing) return existing;
  const pre = diffEl.querySelector("#diffPre") || diffEl.querySelector("pre");
  if (!pre || !isEl(pre.parentNode)) return NOOP;
  const o = opts && typeof opts === "object" ? opts : {};
  const scopeNow = () => { try { return typeof o.getScope === "function" ? String(o.getScope() || "global") : null; } catch { return "global"; } };
  let activeScope = scopeNow();
  const hasScopedPersist = typeof o.getScope === "function" && Boolean(o.persistKey && o.storage);
  const keyForScope = (sc) => (o.persistKey ? (sc != null ? projectScopedKey(o.persistKey, sc) : o.persistKey) : null);
  // v2.2.1 (CTX-02): when scoped per project, disable the store's own single-key persistence so mutations never bleed back into the initial project's key.
  const store = o.store || createDiffCommentStore({ persistKey: hasScopedPersist ? null : (o.persistKey || null), storage: hasScopedPersist ? null : (o.storage || null) });
  if (hasScopedPersist && !o.store) {
    try {
      const initialRaw = o.storage.getItem(keyForScope(activeScope)) || o.storage.getItem(o.persistKey);
      if (initialRaw) store.load(initialRaw);
    } catch { /* ignore corrupt storage */ }
  }
  const syncScope = () => {
    const nextScope = scopeNow();
    if (nextScope === activeScope || !hasScopedPersist) return;
    // Save current scope before switching, then load the newly active project's comments cleanly
    try { o.storage.setItem(keyForScope(activeScope), store.serialize()); } catch { /* ignore */ }
    activeScope = nextScope;
    let raw = null;
    try { raw = o.storage.getItem(keyForScope(activeScope)); } catch { raw = null; }
    try {
      if (raw) store.load(raw);
      else store.clear();
    } catch {
      try { store.clear(); } catch { /* ignore */ }
    }
  };
  const bar = document.createElement("div");
  bar.className = "dc-bar-host";
  bar.setAttribute("data-v2-diff-comments", "");
  bar.hidden = true;
  pre.parentNode.insertBefore(bar, pre);
  const fileNow = () => { try { return typeof o.getFile === "function" ? String(o.getFile() || "") : ""; } catch { return ""; } };

  const refresh = () => {
    syncScope();
    for (const row of [...pre.querySelectorAll(".dc-row")]) row.remove();
    const targets = diffLineTargets(pre, fileNow());
    const at = new Map(targets.map((t) => [`${t.file}\u0000${t.side}\u0000${t.line}`, t.el]));
    for (const c of store.list({ includeResolved: true })) {
      const el = at.get(`${c.file}\u0000${c.side}\u0000${c.line}`);
      if (el) el.insertAdjacentHTML("afterend", diffCommentRowHtml(c, { esc }));
    }
    const n = store.count();
    bar.innerHTML = diffCommentBarHtml(n, { esc });
    bar.hidden = !n;
  };
  const openComposer = (lineEl) => {
    const t = diffLineTargets(pre, fileNow()).find((x) => x.el === lineEl);
    if (!t) return false;
    for (const box of [...pre.querySelectorAll(".dc-composer")]) box.remove();
    lineEl.insertAdjacentHTML("afterend", diffCommentComposerHtml({ file: t.file, line: t.line, side: t.side, snippet: t.text }, { esc }));
    lineEl.nextElementSibling?.querySelector?.("textarea")?.focus?.();
    return true;
  };
  const onDbl = (e) => {
    const line = e?.target?.closest?.(".dl");
    if (!line || !pre.contains(line)) return;
    if (openComposer(line)) e.preventDefault?.();
  };
  pre.addEventListener("dblclick", onDbl);
  const offWire = wireDiffComments(diffEl, store, {
    esc,
    onChange: () => {
      if (o.persistKey && o.storage && activeScope != null) {
        try { o.storage.setItem(keyForScope(activeScope), store.serialize()); } catch { /* ignore */ }
      }
      refresh();
    },
    onSend: (prompt, list) => { try { o.onSend?.(prompt, list); } catch { /* ignore */ } },
  });
  const handle = {
    store, refresh, openComposer,
    render: refresh,
    dispose: () => { offWire(); pre.removeEventListener("dblclick", onDbl); bar.remove(); diffs.delete(diffEl); },
  };
  diffs.set(diffEl, handle);
  refresh();
  return handle;
}

/** Re-anchor comments after the diff view re-renders. Safe no-op when nothing is attached. */
export function refreshDiffComments(diffEl) {
  const h = diffEl ? diffs.get(diffEl) : null;
  try { h?.refresh(); } catch { /* ignore */ }
}

// ------------------------------------------------------------------ usage ledger summary
const ledgers = new WeakMap();

/**
 * Collapsible usage ledger under the Live Usage widget. Collapsed by default (host hidden -> zero extra height). Once
 * opened it always shows its range + group pills, with a plain line while loading, with no usage, or after a failed
 * load (v2.6.1). A compact toggle goes into `toggleIn` when given.
 * opts: { load({ range, groupBy, sinceMs }) -> summary | events | Promise, toggleIn, projectNames(), colorFor(key, groupBy), onToggle(open) }
 */
export function attachUsageLedgerSummary(containerEl, opts = {}) {
  if (!isEl(containerEl)) return NOOP;
  const existing = ledgers.get(containerEl);
  if (existing) return existing;
  const o = opts && typeof opts === "object" ? opts : {};
  const st = { open: false, range: "7d", groupBy: "project", seq: 0 };
  const host = document.createElement("div");
  host.className = "v2-usage-ledger";
  host.setAttribute("data-v2-usage-ledger", "");
  host.hidden = true;
  containerEl.appendChild(host);
  let btn = null;
  if (isEl(o.toggleIn)) {
    o.toggleIn.insertAdjacentHTML("beforeend", `<button type="button" class="btn ghost sm" data-v2-ledger-toggle aria-pressed="false" data-tip="${esc("Usage ledger: cost by project, model and provider")}"><span class="lbl">${esc("Ledger")}</span></button>`);
    btn = o.toggleIn.querySelector("[data-v2-ledger-toggle]");
  }
  const sync = () => {
    host.hidden = !st.open;
    btn?.setAttribute("aria-pressed", String(st.open));
    btn?.classList?.toggle?.("on", st.open);
  };
  const render = async () => {
    if (!st.open) { sync(); return; }
    const mine = ++st.seq;
    const sinceMs = rangeSinceMs(st.range);
    const paint = (summary, emptyText) => { host.innerHTML = usageLedgerHtml(summary, { range: st.range, groupBy: st.groupBy, esc, colorFor: typeof o.colorFor === "function" ? o.colorFor : null, ...(emptyText ? { emptyText } : {}) }); };
    if (!host.firstElementChild) paint(null, "Loading usage…"); // never an empty box while the first load runs
    let data = null; let failed = false;
    try { data = typeof o.load === "function" ? await o.load({ range: st.range, groupBy: st.groupBy, sinceMs }) : null; } catch { failed = true; }
    if (mine !== st.seq || !st.open) return;
    let names = {};
    try { names = (typeof o.projectNames === "function" ? o.projectNames() : o.projectNames) || {}; } catch { names = {}; }
    const summary = aggregateUsageEvents(data ?? [], { groupBy: st.groupBy, sinceMs: Array.isArray(data) ? sinceMs : null, projectNames: names });
    paint(summary, failed ? "Usage could not be loaded. Pick a range to try again." : "");
    sync();
  };
  const offWire = wireUsageLedger(host, {
    onFilterChange: (change) => { if (change.range) st.range = change.range; if (change.groupBy) st.groupBy = change.groupBy; render(); },
  });
  const setOpen = (on) => {
    const was = st.open; st.open = Boolean(on);
    if (!st.open) { st.seq++; host.innerHTML = ""; }
    sync();
    const done = st.open ? render() : Promise.resolve();
    if (was !== st.open) { try { o.onToggle?.(st.open); } catch { /* the host's layout hook */ } }
    return done;
  };
  const onBtn = (e) => { e?.preventDefault?.(); setOpen(!st.open); };
  btn?.addEventListener("click", onBtn);
  const handle = {
    host, render, setOpen,
    isOpen: () => st.open,
    toggle: () => setOpen(!st.open),
    dispose: () => { offWire(); btn?.removeEventListener("click", onBtn); btn?.remove(); host.remove(); ledgers.delete(containerEl); },
  };
  ledgers.set(containerEl, handle);
  sync();
  return handle;
}
