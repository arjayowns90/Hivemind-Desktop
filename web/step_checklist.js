// v1.2.34 live step checklist card inside a chat reply (data: meta.stepChecklist, written by server/step_checklist.mjs).
// Row changes are patched in place: the reply around the card is never re-drawn, so the running ring does not restart.
import { esc } from "./api.js";

export const STEP_MIN = 3;
const LABEL = { done: "Done", in_progress: "In progress", pending: "Not started", failed: "Failed", skipped: "Skipped" };
const svg = (inner) => `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICON = {
  done: svg('<circle cx="8" cy="8" r="6.25"/><path d="M5.2 8.3l2 2 3.7-4.3"/>'),
  in_progress: svg('<circle class="sc-track" cx="8" cy="8" r="6.25"/><path class="sc-arc" d="M8 1.75A6.25 6.25 0 0 1 14.25 8"/>'),
  pending: svg('<circle cx="8" cy="8" r="6.25"/>'),
  failed: svg('<circle cx="8" cy="8" r="6.25"/><path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2"/>'),
  skipped: svg('<circle cx="8" cy="8" r="6.25"/><path d="M5.4 8h5.2"/>'),
};
const statusOf = (s) => (ICON[s?.status] ? s.status : "pending");

/** The steps worth showing: 3 or more, else [] (no card on simple replies). */
export function checklistSteps(meta) {
  const list = Array.isArray(meta?.stepChecklist?.steps) ? meta.stepChecklist.steps.filter((s) => s && typeof s.title === "string" && s.title) : [];
  return list.length >= STEP_MIN ? list : [];
}
const rowInner = (s) => `<span class="sc-ico">${ICON[statusOf(s)]}</span><span class="sc-title">${esc(s.title)}</span><span class="sc-sr">${LABEL[statusOf(s)]}</span>`;

/** Checklist card of one message ("" when there is none). */
export function stepChecklistHtml(m) {
  const steps = checklistSteps(m?.meta); if (!steps.length) return "";
  return `<section class="step-card${m.meta.stepChecklist.live ? " live" : ""}" data-step-card="${esc(m.id)}" aria-label="Steps"><div class="sc-list" role="list">${steps.map((s) => `<div class="sc-row" role="listitem" data-status="${statusOf(s)}">${rowInner(s)}</div>`).join("")}</div></section>`;
}

/** Chat diff signature: the rows are ignored, so a status change never re-renders the reply (patchStepCards does it). */
export const stepCardSig = (html) => String(html ?? "").replace(/<section class="step-card[\s\S]*?<\/section>/g, (c) => `<step-card ${(c.match(/class="sc-row"/g) || []).length}>`);

/** Bring every card under `root` up to date with its message. */
export function patchStepCards(root, msgs) {
  const cards = root?.querySelectorAll?.("[data-step-card]"); if (!cards?.length) return;
  const byId = new Map((msgs || []).map((m) => [m?.id, m]));
  for (const card of cards) {
    const m = byId.get(card.dataset.stepCard); const steps = checklistSteps(m?.meta); if (!steps.length) continue;
    card.classList.toggle("live", Boolean(m.meta.stepChecklist.live));
    const rows = card.querySelectorAll(".sc-row");
    steps.forEach((s, i) => {
      const row = rows[i]; if (!row) return;
      if (row.dataset.status === statusOf(s) && row.querySelector(".sc-title").textContent === s.title) return;
      row.dataset.status = statusOf(s); row.innerHTML = rowInner(s);
    });
  }
}
