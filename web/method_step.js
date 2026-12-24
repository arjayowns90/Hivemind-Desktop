// v2.9.0 Step 4 of the Guided Project Creator (docs/DESIGN_RULES.md DAT-11, MTH-03): how the hard parts will be made.
// Plain DOM inside the creator's own dialog (GPU-00 / GPU-01): methodStepHtml() and methodFoot() are pure strings, and
// createMethodStep() owns the state of the step. One click starts one investigation; Cancel, Back and Close stop it.
// An approval belongs to exactly the answers and pictures it was given for: `key` changes with them, and the server checks again.
//
// Owns: the state of the method step: idle, running, open questions, result, approval.
// Does NOT own: the search for methods and the contract (server/method_architect.mjs, server/project_wizard.mjs), the dialog.
// Data flow: answers and pictures -> one investigation -> proposal -> the user's picks -> approval with two hashes.
// Partners: project_wizard.js (gives the inputs, draws the HTML, builds only with a valid approval).
// Rules: DAT-11, MTH-03, GPU-00, GPU-01.
import { esc } from "./api.js";
import { arr } from "./shared_utils.js";

// ==== Reading a proposal — which method is in force ====
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const TICK = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
export const RECOMMEND_ID = "recommend";

export const pickOf = (d, picks) => (arr(d.options).some((o) => o.id === picks?.[d.id]) ? picks[d.id] : RECOMMEND_ID);
/** The method that is in force for a part: the recommended one, or the one an answer of the user means. */
export function chosenMethod(proposal, picks, pillar) {
  for (const d of arr(proposal?.decisions)) { const o = arr(d.options).find((x) => x.id === pickOf(d, picks)); if (o?.methodId && o.pillarId === pillar.id) return o.methodId; }
  return pillar.recommendedId;
}

// ==== The step — pure HTML ====
function methodCard(p, c, chosen) {
  const on = c.id === chosen; const risks = arr(c.challenged); const best = c.id === p.recommendedId;
  const badge = on ? `<em class="mt-badge on">${best ? "Recommended" : "Your choice"}</em>` : risks.length ? `<em class="mt-badge risk">Challenged Risk</em>` : `<em class="mt-badge">${best ? "Recommended" : "Alternative"}</em>`;
  const missing = arr(c.missingTools).map((t) => `Needs ${t}, which was not found on this PC`);
  const points = [...(on ? [...arr(c.points), c.math, ...risks.map((r) => `Watch out: ${r}`)] : [...risks, ...arr(c.points).slice(0, risks.length ? 1 : 3), c.math]), ...missing].filter(Boolean);
  return `<article class="mt-card${on ? " on" : ""}" aria-label="${esc(c.title)}${on ? ", chosen" : ""}"><header><b>${esc(c.title)}</b>${badge}</header><ul>${points.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></article>`;
}
function decisionCard(d, i, n, picks, { more = false } = {}) {
  const now = pickOf(d, picks);
  return `<section class="mt-box mt-decision" role="group" aria-label="${esc(d.question)}"><div class="mt-dhead"><em class="mt-tag">Key Decision (${i + 1} of ${n})</em>${more ? `<button type="button" class="btn sm" data-mt-next data-keep="mt-next">Next decision</button>` : ""}</div><h4>${esc(d.question)}</h4><div class="mt-opts">`
    + arr(d.options).map((o) => {
      const on = o.id === now;
      return `<button type="button" class="mt-opt${on ? " on" : ""}" data-mt-pick="${esc(d.id)}" data-opt="${esc(o.id)}" data-keep="mt:${esc(d.id)}:${esc(o.id)}" aria-pressed="${on}">${on ? TICK : ""}${esc(o.label)}${o.id === RECOMMEND_ID && d.hint ? ` (${esc(d.hint)})` : ""}</button>`;
    }).join("") + `</div></section>`;
}
const intro = (title, sub) => `<div class="mt-intro"><h3>${esc(title)}</h3><p>${esc(sub)}</p></div>`;
const note = (s) => (s.note ? `<p class="pw-note" role="status">${esc(s.note)}</p>` : "");

/** The page of step 4 (pure). s = { phase, note, result, picks, approval, shown } */
export function methodStepHtml(s) {
  const r = s.result;
  const p = r?.proposal;
  const n = arr(p?.decisions).length;
  if (s.phase === "investigating") {
    return `<div class="mt-wait" role="status"><i class="pw-spin" aria-hidden="true"></i><h3>Finding the right production method…</h3><p>An AI compares really different ways to make your hardest part. Then a second look tries to break the best one.</p><p class="pw-note">This can take a few minutes. Nothing is created or approved.</p>${note(s)}<button type="button" class="btn" data-mt-cancel data-keep="mt-cancel">Cancel</button></div>`;
  }
  if (s.phase === "decisions")
    return `${intro("A Few Decisions First", "Only what really changes the result. You can leave every answer as it is.")}${note(s)}<div class="mt-stack">${p.decisions.map((d, i) => decisionCard(d, i, n, s.picks)).join("")}</div>`;
  if (s.phase === "approve") {
    const parts = arr(p.pillars);
    const families = parts.reduce((x, y) => x + arr(y.candidates).length, 0);
    const sum = s.approval?.summary || r.summary || {};
    const at = n ? (s.shown || 0) % n : 0;
    return `${intro("Production Method & Wave 0 Proof Plan", `Compared ${families} distinct method ${families === 1 ? "family" : "families"} · Challenged assumptions${r.repaired ? " and repaired the plan once" : ""} · ${arr(r.tools?.have).includes("localImage") ? "Local GPU ready" : "No local picture generator"}`)}${note(s)}`
      + parts.map((x) => `${parts.length > 1 ? `<h4 class="mt-part">${esc(x.title)}</h4>` : ""}<div class="mt-cards">${x.candidates.map((c) => methodCard(x, c, chosenMethod(p, s.picks, x))).join("")}</div>`).join("")
      + (n ? decisionCard(p.decisions[at], at, n, s.picks, { more: n > 1 }) : "")
      + `<div class="mt-cards"><section class="mt-box"><h4>Wave 0 Proof Gate (Hardest Case)</h4>${arr(sum.wave0).map((w) => `<p>${esc(w.text)} · ${esc(w.proof)}</p>`).join("")}${sum.falsePass ? `<p>Could it pass and still be wrong? ${esc(sum.falsePass)}</p>` : ""}</section>`
      + `<section class="mt-box"><h4>Active Rules &amp; Built-In Exceptions</h4><p>${arr(sum.rules).map(esc).join(" · ")}</p></section></div>`;
  }
  const why = s.phase === "unresolved" ? r?.reason || "" : "";
  return `<div class="mt-open" role="status"><h3>${why ? "The method is still undecided" : "No method is chosen yet"}</h3>${why ? `<p>${esc(why)}</p>` : ""}${note(s)}<p>You can try again, or go on without one. Then nothing is guessed: Wave 0 starts with one discovery task that finds a method and asks you to approve it. No other work is planned before that.</p><button type="button" class="btn sm" data-mt-start data-keep="mt-start">${why ? "Try again" : "Find the method"}</button></div>`;
}

/** The right side of the footer: { hint, next } (html). `pictures` = approved concept pictures. */
export function methodFoot(s, pictures = 0) {
  const go = (attr, label, off = false) => `<button type="button" class="btn primary" ${attr} data-keep="next"${off ? " disabled" : ""}>${label}</button>`;
  if (s.phase === "investigating") return { hint: "", next: "" };
  if (s.phase === "decisions") return { hint: "", next: go("data-mt-decided", "Compare Methods") };
  if (s.phase === "approve")
    return { hint: `Approval locked to your ${pictures ? plural(pictures, "concept picture") : "answers"}`, next: s.approval ? go("data-next", "Next") : go("data-mt-approve", s.saving ? "Locking…" : "Approve &amp; Lock Method", s.saving) };
  return { hint: "Method undecided", next: go("data-mt-skip", "Continue with Discovery First") };
}

const PHASES = ["decisions", "approve", "unresolved"];
// ==== State — one run at a time, late answers dropped ====
/**
 * deps: { api, inputs() -> { typeId, name, answers, followUps, approvedConcepts }, render(), focusOn(sel), done(), fail(message) }
 * State survives in a draft through save() / restore(). scaffoldValue() is what the server takes as `method`.
 */
export function createMethodStep({ api, inputs, render, focusOn, done, fail }) {
  const blank = () => ({ phase: "idle", note: "", key: null, result: null, picks: {}, approval: null, skipped: false, saving: false, shown: 0 });
  let s = blank();
  let run = null;
  const keyNow = () => JSON.stringify(inputs());
  const stop = () => {
    run?.abort();
    run = null;
  };
  const reset = (text = "") => {
    stop();
    s = { ...blank(), note: text };
  };
  const firstPhase = (r) => (r.status !== "resolved" ? "unresolved" : arr(r.proposal.decisions).length ? "decisions" : "approve");
  const focusPhase = () => focusOn(s.phase === "investigating" ? "[data-mt-cancel]" : ".pw-foot .btn.primary");

  async function start() {
    if (run) return;
    const again = s.note;
    s = { ...blank(), phase: "investigating", note: again, key: keyNow() };
    // A reset puts a new object into s. Comparing the two tells an answer for old inputs from a current one.
    const mine = s;
    const ctl = run = new AbortController();
    render();
    focusPhase();
    try {
      const r = await api("/api/v2/wizard/method", inputs(), { signal: ctl.signal });
      if (run !== ctl || s !== mine) return;
      Object.assign(s, { result: r, note: "", phase: firstPhase(r) });
    } catch (e) { if (run !== ctl || s !== mine) return; Object.assign(s, { phase: "unresolved", note: "", result: { status: "unresolved", reason: e.message } }); } finally { if (run === ctl) { run = null; render(); focusPhase(); } }
  }
  async function approve() {
    if (s.saving) return;
    const mine = s;
    s.saving = true;
    render();
    try {
      const a = await api("/api/v2/wizard/method-approve", { ...inputs(), proposal: s.result.proposal, picks: s.picks, inputHash: s.result.inputHash });
      if (s !== mine) return;
      s.approval = { inputHash: a.inputHash, contractHash: a.contractHash, summary: a.summary };
      s.saving = false;
      done();
    } catch (e) { if (s !== mine) return; s.saving = false; if (e.data?.code === "method_approval_stale") reset("Your answers or pictures changed, so the method has to be found and approved again."); fail(e.message); }
  }
  /** Any change of an answer or a picture ends the approval, and what was found for the old ones. */
  const fresh = () => s.key === null || s.key === keyNow();
  function invalidate() {
    if (fresh()) return false;
    reset("Your answers or pictures changed, so the method has to be found and approved again.");
    return true;
  }

  return {
    get state() { return s; }, get busy() { return Boolean(run); }, reset, stop, invalidate, start,
    /** The step is opened by the user's click on Next: what is known stays, else the investigation starts. */
    enter() {
      if (!invalidate() && s.phase === "idle") s.note = "";
      if (s.phase === "idle" && !s.skipped) void start();
    },
    cancel() { if (run) reset("Cancelled. Nothing was decided."); },
    ready: () => fresh() && Boolean(s.approval || s.skipped),
    scaffoldValue: () => (s.approval && fresh() ? { proposal: s.result.proposal, picks: s.picks, inputHash: s.approval.inputHash, contractHash: s.approval.contractHash } : { unresolved: true, reason: s.result?.reason || "" }),
    save: () => (PHASES.includes(s.phase) && s.result ? { phase: s.phase, key: s.key, result: s.result, picks: s.picks, approval: s.approval, skipped: s.skipped } : s.skipped ? { phase: "idle", key: s.key, skipped: true } : null),
    restore(d) {
      reset();
      if (d && (d.phase === "idle" || (PHASES.includes(d.phase) && d.result && (d.phase === "unresolved" || Array.isArray(d.result.proposal?.pillars)))))
        s = { ...blank(), phase: d.phase, key: d.key ?? null, result: d.result || null, picks: d.picks || {}, approval: d.approval || null, skipped: d.skipped === true };
      invalidate();
    },
    /** true when the click belonged to this step. */
    click(e) {
      const at = (x) => e.target.closest(x);
      if (at("[data-mt-cancel]")) {
        reset("Cancelled. Nothing was decided.");
        render();
        focusOn("[data-mt-start]");
        return true;
      }
      if (at("[data-mt-start]")) {
        s.note = "";
        void start();
        return true;
      }
      if (at("[data-mt-decided]")) {
        s.phase = "approve";
        render();
        focusOn("[data-mt-approve]");
        return true;
      }
      if (at("[data-mt-approve]")) {
        void approve();
        return true;
      }
      if (at("[data-mt-skip]")) {
        s.skipped = true;
        s.approval = null;
        s.key = keyNow();
        done();
        return true;
      }
      if (at("[data-mt-next]")) {
        s.shown = ((s.shown || 0) + 1) % s.result.proposal.decisions.length;
        render();
        return true;
      }
      const o = at("[data-mt-pick]");
      if (!o) return false;
      if (!s.saving) {
        s.picks = { ...s.picks, [o.dataset.mtPick]: o.dataset.opt };
        s.approval = null;
        render();
      } // another answer is another contract
      return true;
    },
  };
}
