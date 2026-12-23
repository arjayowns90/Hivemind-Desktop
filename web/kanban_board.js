// v2.0.0 Phase 3 — drag-and-drop 5-column Kanban board (Pillar #12). Pure render + delegated wiring; no inline handlers.
// Council rule: a drag alone never triggers an irreversible merge — moving into Done always requires confirmation,
// and moving into Buzzing dispatches through planWave (never a second dispatcher).

export const KANBAN_COLUMNS = Object.freeze([
  Object.freeze({ id: "backlog", label: "Backlog" }),
  Object.freeze({ id: "planned", label: "Planned" }),
  Object.freeze({ id: "buzzing", label: "Buzzing" }),
  Object.freeze({ id: "review", label: "Review" }),
  Object.freeze({ id: "done", label: "Done" }),
]);

const COLUMN_IDS = new Set(KANBAN_COLUMNS.map((c) => c.id));
const DRAG_MIME = "application/x-hmd-kanban-card";

function defaultEsc(v) {
  return String(v ?? "").replace(/[&<>"'`]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" })[c]);
}

function columnOf(card) {
  const c = typeof card?.column === "string" ? card.column.trim().toLowerCase() : "";
  return COLUMN_IDS.has(c) ? c : "backlog";
}

/** Decide whether a card may move to `toColumn` and what side effect the move implies. */
export function validateKanbanMove(card, toColumn) {
  const to = typeof toColumn === "string" ? toColumn.trim().toLowerCase() : "";
  if (!COLUMN_IDS.has(to)) return { allowed: false, reason: "unknown column" };
  if (!card || typeof card !== "object") return { allowed: false, reason: "missing card" };
  if (columnOf(card) === to) return { allowed: false, reason: "card is already in that column" };
  if (to === "done") {
    return { allowed: true, requiresConfirm: true, action: "merge_and_close", confirmText: "Merge worktree and mark Done?" };
  }
  if (to === "buzzing") return { allowed: true, requiresConfirm: false, action: "dispatch_via_planwave" };
  if (to === "review") return { allowed: true, requiresConfirm: false, action: "move_to_review" };
  return { allowed: true, requiresConfirm: false, action: "move" };
}

/** Only plain hex / hsl() colours may reach the style attribute. */
const safeColor = (c) => (/^(?:#[0-9a-f]{3,8}|hsl\(\d{1,3} \d{1,3}% \d{1,3}%\))$/i.test(String(c || "")) ? String(c) : "#f5b942");

/** v2.6.0: a steady colour per department id, so its badge looks the same in every column. */
export function deptBadgeColor(id) {
  let h = 0; for (const ch of String(id || "")) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return `hsl(${h % 360} 70% 66%)`;
}

/** Partition cards into the 5 column buckets (unknown column -> backlog). */
export function groupCardsByColumn(cards) {
  const out = {};
  for (const c of KANBAN_COLUMNS) out[c.id] = [];
  for (const card of Array.isArray(cards) ? cards : []) {
    if (!card || typeof card !== "object") continue;
    out[columnOf(card)].push(card);
  }
  return out;
}

function cardHtml(card, esc) {
  const pills = [];
  // v2.6.0 Hive Studio: which department this task belongs to (icon + coloured badge, moves with the card)
  if (card.deptId && card.deptName) pills.push(`<span class="kb-pill kb-dept" data-kb-dept="${esc(card.deptId)}" style="--dc:${esc(safeColor(card.deptColor))}">${esc(card.deptIcon || "🐝")} ${esc(card.deptName)}</span>`);
  if (card.branch) pills.push(`<span class="kb-pill kb-branch">${esc(card.branch)}</span>`);
  if (card.owner) pills.push(`<span class="kb-pill kb-owner">${esc(card.owner)}</span>`);
  const notes = Number(card.noteCount);
  if (Number.isFinite(notes) && notes > 0) pills.push(`<span class="kb-pill kb-notes">${esc(Math.floor(notes))}</span>`);
  return `<div class="kb-card" draggable="true" data-kb-id="${esc(card.id)}">`
    + `<div class="kb-card-title">${esc(card.title ?? "")}</div>`
    + (pills.length ? `<div class="kb-card-meta">${pills.join("")}</div>` : "")
    + `</div>`;
}

/** Render the board. `esc` defaults to a strict HTML escaper. */
export function kanbanBoardHtml(cards, { esc } = {}) {
  const e = typeof esc === "function" ? esc : defaultEsc;
  const groups = groupCardsByColumn(cards);
  const cols = KANBAN_COLUMNS.map((col) => {
    const list = groups[col.id];
    return `<section class="kb-col" data-kb-col="${col.id}">`
      + `<header class="kb-col-head"><span class="kb-col-label">${e(col.label)}</span><span class="kb-col-count">${list.length}</span></header>`
      + `<div class="kb-col-body">${list.map((c) => cardHtml(c, e)).join("")}</div>`
      + `</section>`;
  });
  return `<div class="kb-board">${cols.join("")}</div>`;
}

/** Delegated HTML5 drag/drop wiring. Returns an unwire() function. */
export function wireKanbanBoard(container, { onMoveRequest } = {}) {
  if (!container || typeof container.addEventListener !== "function") return () => {};
  let draggingId = null;
  const colFrom = (target) => (target && typeof target.closest === "function" ? target.closest("[data-kb-col]") : null);

  const onDragStart = (ev) => {
    const card = ev.target && typeof ev.target.closest === "function" ? ev.target.closest("[data-kb-id]") : null;
    if (!card) return;
    draggingId = card.getAttribute("data-kb-id");
    try {
      ev.dataTransfer?.setData(DRAG_MIME, draggingId);
      ev.dataTransfer?.setData("text/plain", draggingId);
      if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
    } catch { /* some hosts block setData; the closure id still works */ }
  };
  const onDragOver = (ev) => {
    if (!colFrom(ev.target)) return;
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
  };
  const onDrop = (ev) => {
    const col = colFrom(ev.target);
    if (!col) return;
    ev.preventDefault();
    let cardId = null;
    try { cardId = ev.dataTransfer?.getData(DRAG_MIME) || null; } catch { cardId = null; }
    cardId = cardId || draggingId;
    draggingId = null;
    if (!cardId) return;
    const toColumn = col.getAttribute("data-kb-col");
    if (typeof onMoveRequest === "function") onMoveRequest({ cardId, toColumn });
  };
  const onDragEnd = () => { draggingId = null; };

  container.addEventListener("dragstart", onDragStart);
  container.addEventListener("dragover", onDragOver);
  container.addEventListener("drop", onDrop);
  container.addEventListener("dragend", onDragEnd);
  return () => {
    container.removeEventListener("dragstart", onDragStart);
    container.removeEventListener("dragover", onDragOver);
    container.removeEventListener("drop", onDrop);
    container.removeEventListener("dragend", onDragEnd);
  };
}
