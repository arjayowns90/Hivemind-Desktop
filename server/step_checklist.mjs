// v1.2.34 live step checklist: the data behind the checklist card in the chat (web/step_checklist.js draws it).
// meta.stepChecklist = { live, steps: [{ title, status, workerId? }] } on the Queen message that started the work.
//   - from the Queen: an optional STEPS JSON array in her output;
//   - automatic: every batch of 3 or more bees, flipped pending -> in_progress -> done | failed as they start and finish.
// Fewer than STEP_MIN steps is ordinary chat and never gets a card.

export const STEP_MIN = 3;
export const STEP_MAX = 20;
export const STEP_TITLE_MAX = 120;
export const STEP_STATUSES = Object.freeze(["pending", "in_progress", "done", "failed", "skipped"]);
const ALIASES = { completed: "done", complete: "done", finished: "done", active: "in_progress", running: "in_progress", working: "in_progress", doing: "in_progress", todo: "pending", queued: "pending", error: "failed", cancelled: "skipped", canceled: "skipped" };

const oneLine = (v) => String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s{2,}/g, " ").trim();
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

export function stepStatus(v) {
  const k = String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return STEP_STATUSES.includes(k) ? k : ALIASES[k] || "pending";
}

/** Sanitise a raw STEPS array (strings or { title, status }). [] when fewer than STEP_MIN real steps are left. */
export function cleanSteps(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.steps) ? raw.steps : [];
  const out = [];
  for (const it of list) {
    const title = clip(oneLine(typeof it === "string" ? it : typeof it?.title === "string" ? it.title : ""), STEP_TITLE_MAX);
    if (title) out.push({ title, status: stepStatus(it?.status) });
    if (out.length >= STEP_MAX) break;
  }
  return out.length >= STEP_MIN ? out : [];
}

/**
 * Take the STEPS section out of the Queen's raw output: { text, steps }. Only `STEPS:` on its own line directly followed
 * by a JSON array counts, so a reply that merely talks about steps is left alone.
 */
export function extractSteps(text) {
  const s = String(text || "");
  const m = /^[ \t]*(?:#+[ \t]*)?\**STEPS\**[ \t]*:?\**\s*(```(?:json)?\s*)?(?=\[)/m.exec(s);
  if (!m) return { text: s, steps: [] };
  const from = m.index + m[0].length;
  let end = -1; let depth = 0; let str = false;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (str) { if (c === "\\") i++; else if (c === '"') str = false; continue; }
    if (c === '"') str = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) { end = i + 1; break; }
  }
  if (end < 0) return { text: s, steps: [] };
  let raw;
  try { raw = JSON.parse(s.slice(from, end)); } catch { return { text: s, steps: [] }; }
  let after = s.slice(end);
  if (m[1]) after = after.replace(/^\s*```/, "");
  return { text: `${s.slice(0, m.index).trimEnd()}\n${after}`, steps: cleanSteps(raw) };
}

/** Short plain title for one bee's job: the Queen's bee name, else the first sentence of its instructions. */
export function stepTitle(item) {
  const name = oneLine(item?.name);
  const first = oneLine(String(item?.task || "").split(/\n|(?<=[.!?])\s/)[0]).replace(/^[#*\-\s]+/, "").replace(/[.:]$/, "");
  return clip(name || first || "Step", 80);
}

/** Settle a checklist whose work is over: a step that never finished is shown as skipped, and nothing spins any more. */
export function settleChecklist(cl) {
  if (!cl || !cl.live || !Array.isArray(cl.steps)) return cl;
  return { ...cl, live: false, steps: cl.steps.map((s) => (s.status === "pending" || s.status === "in_progress" ? { ...s, status: "skipped" } : s)) };
}

/** Outcome of one finished bee -> step status (a bee that was held back or stopped by the user did not fail). */
export const resultStatus = (r) => (r?.ok ? "done" : r?.blocked || r?.userStopped || r?.stopped ? "skipped" : "failed");

/**
 * Live checklist of one batch. write(checklist) saves + broadcasts it. titles: the Queen's own steps, used when she
 * listed exactly one per bee. Under STEP_MIN bees there is no automatic checklist; when the Queen listed steps herself,
 * her current step runs while the bees work and takes their outcome. Returns { set, finish } or null.
 */
export function createBatchChecklist({ items, titles = [], write }) {
  if (!Array.isArray(items) || !items.length) return null;
  if (items.length < STEP_MIN) return titles.length >= STEP_MIN ? queenChecklist(titles, write) : null;
  const own = titles.length === items.length;
  let cl = { live: true, steps: items.map((it, i) => ({ title: own ? titles[i].title : stepTitle(it), status: "pending" })) };
  write(cl);
  return {
    set(i, status, workerId = null) {
      const cur = cl.steps[i]; if (!cur || !cl.live || cur.status === status) return;
      cl = { ...cl, steps: cl.steps.map((s, k) => (k === i ? { ...s, status, ...(workerId ? { workerId } : {}) } : s)) };
      write(cl);
    },
    finish() { if (cl.live) { cl = settleChecklist(cl); write(cl); } },
  };
}

function queenChecklist(titles, write) {
  const steps = titles.map((s) => ({ title: s.title, status: s.status }));
  if (!steps.some((s) => s.status === "in_progress")) { const next = steps.find((s) => s.status === "pending"); if (next) next.status = "in_progress"; }
  write({ live: true, steps });
  return {
    set() {},
    finish(results = []) {
      const all = results.map(resultStatus);
      const out = all.includes("failed") ? "failed" : !all.length || all.includes("skipped") ? "skipped" : "done";
      write({ live: false, steps: steps.map((s) => (s.status === "in_progress" ? { ...s, status: out } : s)) });
    },
  };
}
