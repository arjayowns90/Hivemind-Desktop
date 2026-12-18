// Options > Typing & Spelling: "Learned auto-corrections" list (typo -> correction pairs learned from right-click picks).
// Pure HTML + one delegated click handler inside the Options modal DOM (no new windows, popups or composited layers).

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Sorted [typo, correction] pairs from saved settings.spellLearned. */
export function learnedPairs(learned) {
  if (!learned || typeof learned !== "object" || Array.isArray(learned)) return [];
  return Object.entries(learned)
    .filter(([t, c]) => typeof t === "string" && typeof c === "string" && t && c)
    .sort(([a], [b]) => a.localeCompare(b));
}

/** Row HTML for the Typing & Spelling card: header + Clear all, then the pair list or a clean empty state. */
export function learnedCorrectionsHtml(learned) {
  const pairs = learnedPairs(learned);
  const n = pairs.length;
  const hint = n
    ? `${n} learned correction${n === 1 ? "" : "s"} · auto-corrected as you type`
    : "Right-click a misspelled word and pick a fix — it is auto-corrected next time.";
  const list = n
    ? `<ul class="spell-learned-list" data-spell-learned-list>${pairs.map(([t, c]) => `<li class="spell-learned-item" data-spell-learned-item="${esc(t)}"><span class="sl-typo">${esc(t)}</span><span class="sl-arrow" aria-hidden="true">→</span><span class="sl-fix">${esc(c)}</span><button type="button" class="btn sm ghost sl-remove" data-spell-learned-remove="${esc(t)}" aria-label="Remove ${esc(t)} → ${esc(c)}" data-tip="Stop auto-correcting ${esc(t)}">×</button></li>`).join("")}</ul>`
    : `<p class="spell-learned-empty" data-spell-learned-empty>No learned corrections yet.</p>`;
  return `<div class="opt-row opt-row-stack" data-spell-learned-row><div class="spell-learned-head"><div class="opt-row-info"><span class="opt-row-title">Learned auto-corrections</span><span class="opt-row-hint" data-spell-learned-count>${esc(hint)}</span></div><div class="opt-row-ctl"><button type="button" class="btn sm ghost" data-spell-learned-clear ${n ? "" : "disabled"}>Clear all</button></div></div>${list}</div>`;
}

/**
 * Wire remove / Clear all. `save(patch)` PATCHes /api/settings and resolves with saved settings;
 * `onSaved(saved)` re-renders and refreshes the live engine. Errors go to `onError`.
 */
export function wireLearnedCorrections(root, { save, onSaved, onError } = {}) {
  const row = root?.querySelector?.("[data-spell-learned-row]");
  if (!row || typeof save !== "function") return;
  let busy = false;
  row.addEventListener("click", async (e) => {
    const rm = e.target?.closest?.("[data-spell-learned-remove]");
    const clear = !rm && e.target?.closest?.("[data-spell-learned-clear]");
    if ((!rm && !clear) || busy) return;
    e.preventDefault?.();
    const patch = rm ? { spellLearnedRemove: rm.getAttribute("data-spell-learned-remove") } : { spellLearned: {} };
    busy = true;
    try {
      const saved = await save(patch);
      onSaved?.(saved);
    } catch (err) {
      onError?.(err);
    } finally {
      busy = false;
    }
  });
}
