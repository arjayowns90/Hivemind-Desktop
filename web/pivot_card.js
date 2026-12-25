// v2.9.0 The proof gate card in the chat (docs/DESIGN_RULES.md MTH-04, MTH-06, MTH-08). Plain DOM inside the chat list, like
// every other Studio card (GPU-00 / GPU-01): no window, no overlay, no layer of its own.
// It shows only what the server measured. A project without a production contract never gets a card.
// pivotCardHtml() is a pure string (tested in Node); createPivotCard() owns the small UI state and the clicks.
//
// Owns: the proof card in the chat: its words, its buttons, and which state of it the user dismissed.
// Does NOT own: the verdict, the gate and the exceptions (server/production_gate.mjs), merging (server/studio.mjs).
// Data flow: gate route -> view -> card. A click -> one POST -> the answer already holds the new view -> redraw.
// Partners: hill_card.js (phase and seal words), app.js (project, chat and picture viewer), server/v2_routes.mjs (routes).
// Rules: MTH-04, MTH-06, MTH-07, MTH-08, GPU-00, GPU-01.
import { esc } from "./api.js";
import { jobPhase, waxSealText } from "./hill_card.js";
import { arr } from "./shared_utils.js";

// ==== Words — verdicts and exceptions in plain language ====
export const PLATEAU_TEXT = "Two focused fixes did not improve this";
const PROOF = {
  PASS: ["ok", "Passed"], POLISH: ["ok", "Passed, polish left"], IMPLEMENTATION_FIX: ["warn", "Fix needed"], METHOD_FAILURE_PIVOT: ["bad", "Method Pivot"], MISSING_ASSET: ["bad", "Asset missing"], UNVERIFIED: ["warn", "Not proven"],
};
const EXCEPTION = {
  user_approved_greybox: "Simple stand-ins", registered_vector_or_hud: "Registered HUD/vector UI", capture_ladder_rung: "Off-screen proof capture", approved_playtest: "Visible test window", single_maker_connected: "Same maker reviews",
  hard_constraint_single_method: "Only one method possible", user_continue_unproven: "Going on without proof", user_supplied_capture: "Your own screenshot", user_override_unproven: "Rule switched off", user_edited_export: "Edited contract file",
};
const CEILING = { PASS: "can still pass", UNVERIFIED: "never counts as proven", MISSING_ASSET: "still owes the asset" };

// ==== Which part the card shows, and why ====
/** The one part the card talks about: a decision that waits for the user comes first, then the worst result. */
export function focusPillar(view) {
  const closed = arr(view?.pillars).filter((p) => !p.open);
  const rank = (p) => (p.reviewRequired ? 0 : p.awaitingApproval ? 1 : p.verdict === "METHOD_FAILURE_PIVOT" ? 2 : p.verdict ? 3 : 4);
  return closed.map((p, i) => [rank(p), i, p]).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0]?.[2] || null;
}

/** Is there a card for this chat? Not for a legacy project, an unapproved contract, an open gate, a running job, an active Queen/Direct turn or another chat's job. */
export function hasPivotCard(view, { threadId = null, job = null, threadBusy = false } = {}) {
  if (!view?.contract || view.contract.approved !== true || !view.gate || view.gate.open || !focusPillar(view))
    return false;
  if (threadBusy) return false;
  if (job && jobPhase(job) === "live") return false;
  return !(view.job?.threadId && threadId && view.job.threadId !== threadId);
}

function title(view, p) {
  if (view.gate.stale) return "Contract File Was Edited";
  if (p.reviewRequired) return "Your Decision Needed";
  return p.awaitingApproval ? "Ready for Your Approval" : "Scaling Paused";
}
/** What happened, and what helps now: exactly two lines. */
export function diagnosis(view, p) {
  const name = `"${p.title}"`;
  const next = p.nextMethod ? `"${p.nextMethod.title}"` : null;
  const wanted = arr(view.contract.pillars.find((x) => x.id === p.id)?.observables); const stuck = arr(p.attempts).filter((a) => a.focusedFixes >= (view.gate.maxFocusedFixes || 2)).map((a) => wanted.find((o) => o.id === a.observableId)?.text || a.observableId);
  if (view.gate.stale)
    return ["The contract file in docs/production was edited outside Hivemind.", "The approved contract still counts. Approve the edit or restore the file, then the proof can go on."];
  if (p.reviewRequired)
    return [`${name} already changed its method ${p.pivots} times.`, "Decide about the target or the effort before another method is tried."];
  if (p.awaitingApproval)
    return [`${name}: ${p.message || "The proof passed."}`, "Look at the result yourself. Your approval unlocks this part."];
  if (p.verdict === "METHOD_FAILURE_PIVOT") {
    return [p.basis === "plateau" ? `${PLATEAU_TEXT}${stuck.length ? `: ${stuck.slice(0, 2).join("; ")}` : ""}` : p.message || `The method of ${name} was given up.`,
      next ? `Another method is worth a try: ${next}.` : "The contract names no other method, so a new one has to be found first."];
  }
  if (p.verdict === "MISSING_ASSET")
    return [`${name}: ${p.message}`, "Changing the code cannot replace a missing asset. It has to be made or supplied."];
  if (p.verdict === "IMPLEMENTATION_FIX")
    return [`${name}: ${p.message}`, "The method can still work. Ask for one focused fix, or switch the method."];
  return [`${name}: ${p.message || "Nothing has been proven yet."}`, "Only research and the small proof job run until this part is proven."];
}

const scopeText = (x, view) => [arr(x.scope?.paths).join(", "), view.contract.pillars.find((p) => p.id === x.scope?.pillarId)?.title, arr(x.scope?.obligationIds).join(", ")].filter(Boolean).join("; ");
// ==== The card — pure HTML ====
function exceptionsHtml(view, busy) {
  const list = arr(view.exceptions);
  const one = (x) => `<span class="pv-ex" title="${esc(x.about)}">${esc(EXCEPTION[x.predicateId] || x.predicateId)} <span class="muted">(${esc([scopeText(x, view), x.grantedBy === "user_click" ? "allowed by you" : "in the approved contract", CEILING[x.ceiling] || `at most ${x.ceiling}`].filter(Boolean).join("; "))})</span>${x.revocable ? ` <button type="button" class="pv-x" data-pv-revoke="${esc(x.id)}" aria-label="Take back: ${esc(EXCEPTION[x.predicateId] || x.predicateId)}"${busy ? " disabled" : ""}>×</button>` : ""}</span>`;
  return `<div class="pv-exs"><b>Active exceptions:</b> ${list.length ? list.map(one).join(" · ") : `<span class="muted">none</span>`}</div>`;
}

function framesHtml(p, urlOf) {
  const e = p.evidence; const frames = arr(e?.frames).slice(0, 3); if (!frames.length) return "";
  const said = [e.grade === "user_supplied" ? "Your own screenshot, so it proves nothing by itself" : "Captured from real render", e.hashVerified ? "Hash verified" : "Changed after the capture", p.reviewer === "independent" ? "Independent critic" : p.reviewer === "same_maker" ? "Reviewed by the same maker" : "", e.current ? "" : "From an older contract version"].filter(Boolean);
  return `<div class="pv-frames">${frames.map((f) => `<button type="button" class="pv-frame" data-pv-frame="${esc(f.url)}" aria-label="Open proof picture ${f.n} full screen"><img src="${esc(urlOf(f.url))}" alt="Proof picture ${f.n} of ${esc(p.title)}" loading="lazy" draggable="false"></button>`).join("")}</div><p class="pv-cap${e.hashVerified ? "" : " hs-bad"}">${esc(said.join(" · "))}</p>`;
}

/** Can the finished job be merged from this card? Its build has to be fine, or at least not known to be broken. */
const mergeable = (view) => ["passed", "unverified"].includes(view.waxSeal?.status);

/** Stable key for the current gate state so dismissing a non-urgent card stays dismissed until the gate actually changes. */
const pivotStateKey = (view, p) => `${view?.contract?.revision ?? 0}|${view?.gate?.stale ? 1 : 0}|${p?.id || ""}|${p?.verdict || ""}|${p?.awaitingApproval ? 1 : 0}|${p?.reviewRequired ? 1 : 0}|${p?.message || ""}|${view?.job?.id || ""}|${view?.job?.status || ""}`;

/** "Proof budget: 24 (raised by you)": only when the user changed the contract's own limit. */
export const budgetPillHtml = (p) => (p?.budget?.raisedByUser === true ? `<span class="hs-chip warn" title="${esc(`${p.budget.launches} of ${p.budget.maxLaunches} launches and ${p.budget.newAssets} of ${p.budget.maxNewAssets} new art files used`)}">Proof budget: ${esc(p.budget.maxLaunches)} (raised by you)</span>` : "");

/** The whole card, or "" when there is nothing to show. */
export function pivotCardHtml({ view = null, threadId = null, job = null, threadBusy = false, busy = null, error = "", urlOf = (u) => u, dismissedKey = null } = {}) {
  if (!hasPivotCard(view, { threadId, job, threadBusy })) return "";
  const p = focusPillar(view);
  const stateKey = pivotStateKey(view, p);
  if (dismissedKey && dismissedKey === stateKey && !p.awaitingApproval && !p.reviewRequired && !view.gate.stale)
    return "";
  const dis = busy ? " disabled" : "";
  const wax = view.waxSeal;
  const more = view.pillars.filter((x) => !x.open).length - 1;
  const [cls, label] = p.awaitingApproval || p.verdict ? PROOF[p.verdict] || PROOF.UNVERIFIED : ["warn", "Not tried yet"];
  const waxCls = wax?.status === "passed" ? "ok" : wax?.status === "failed" ? "bad" : "warn";
  const review = view.job && jobPhase(view.job) !== "closed" && jobPhase(view.job) !== "paused";
  const branch = review && view.job.isolated;
  const help = [
    p.needs === "capture_ladder_rung" ? `<button type="button" class="btn sm" data-pv-allow="capture_ladder_rung"${dis}>Allow Off-Screen Capture</button>` : "",
    p.needs === "single_maker_connected" ? `<button type="button" class="btn sm" data-pv-allow="single_maker_connected"${dis}>Allow Same Maker to Review</button>` : "",
    p.awaits === "user_supplied" ? `<label class="btn sm pv-file${busy ? " off" : ""}">Add My Screenshot<input type="file" accept="image/png" data-pv-file${dis}></label>` : "",
  ].join("");
  const canPivot = p.verdict === "METHOD_FAILURE_PIVOT" || p.verdict === "IMPLEMENTATION_FIX";
  const primary = p.awaitingApproval ? `<button type="button" class="btn sm primary" data-pv-approve${dis}>${busy === "approve" ? "Approving…" : "Approve Proof &amp; Unlock"}</button>`
    : p.reviewRequired || view.gate.stale ? "" : !p.verdict ? `<button type="button" class="btn sm primary" data-pv-start${dis}>Start the Proof</button>` : canPivot ? `<button type="button" class="btn sm primary" data-pv-pivot${dis}>${busy === "pivot" ? "Switching…" : "Switch Method &amp; Re-Prove"}</button>` : "";
  const dismissBtn = !p.awaitingApproval && !p.reviewRequired && !view.gate.stale ? `<button type="button" class="pv-x" data-pv-dismiss="${esc(stateKey)}" aria-label="Hide proof gate banner until status changes" title="Hide until status changes"${dis}>×</button>` : "";
  // the way on for a part nobody can prove here (no capture for this kind of project, no reviewer); an edited or undecided contract has to be settled first
  const goOn = p.awaitingApproval || view.gate.stale || view.contract.resolved !== true ? "" : `<button type="button" class="btn sm" data-pv-continue${dis}>${busy === "continue" ? "Going on…" : "Continue Without Proof"}</button>`;
  return `<div class="msg hs-card-row"><section class="hs-card pv-card" role="group" aria-label="Wave 0 proof gate" data-pv-pillar="${esc(p.id)}">`
    + `<header><b>Wave 0 Proof Gate — ${esc(title(view, p))}</b><span class="pv-pills">${wax && wax.status !== "idle" ? `<span class="hs-chip ${waxCls}">Wax Seal: ${esc(waxSealText(wax))}</span>` : ""}<span class="hs-chip ${cls}">Proof Seal: ${esc(label)}</span>${budgetPillHtml(p)}${dismissBtn}</span></header>`
    + `<div class="hs-card-b">${framesHtml(p, urlOf)}<ul>${diagnosis(view, p).map((t) => `<li>${esc(t)}</li>`).join("")}</ul>${more > 0 ? `<p class="muted">${more} more ${more === 1 ? "part is" : "parts are"} not proven yet.</p>` : ""}${help ? `<div class="pv-help">${help}</div>` : ""}${exceptionsHtml(view, busy)}${error ? `<div class="hs-err" role="alert">${esc(error)}</div>` : ""}</div>`
    + `<footer>${review ? `<button type="button" class="btn sm" data-pv-keep${dis}>${branch ? "Keep Branch" : "Keep Changes"}</button>` : ""}${branch ? `<button type="button" class="btn sm" data-pv-merge${busy || !mergeable(view) ? " disabled" : ""}${mergeable(view) ? "" : ` title="The Wax Seal has not passed yet"`}>Merge Systems Code Only</button>` : ""}<span class="pv-gap"></span><button type="button" class="btn sm" data-pv-target${dis}>Change Target</button>${goOn}${primary}</footer></section></div>`;
}

// ==== State and clicks ====
/**
 * UI state + clicks. deps: { api, toast, confirmBox, getContext() -> { projectId, threadId, job }, isBusy(threadId), rerender(), refresh(), urlOf(url) (adds the
 * access token), openImage(url, from), prefill(text) }.
 */
export function createPivotCard({ api, toast, confirmBox, getContext, isBusy = () => false, rerender, refresh = () => {}, urlOf = (u) => u, openImage = () => {}, prefill = () => {} }) {
  const ui = { projectId: null, view: null, busy: null, error: "", dismissedKey: null }; let asked = 0;
  const base = (id = ui.projectId) => `/api/projects/${encodeURIComponent(id)}/production-gate`;
  const take = (r) => { ui.view = r?.contract ? r : null; };
  /** Read the gate again. An answer for a project that is no longer open is dropped; an error shows no card. */
  async function load(projectId = getContext().projectId) {
    const mine = ++asked;
    if (projectId !== ui.projectId) {
      ui.view = null;
      ui.error = "";
    }
    ui.projectId = projectId || null;
    if (!projectId) return;
    let r = null;
    try { r = await api(base(projectId)); } catch { /* no gate to show */ }
    if (mine !== asked) return;
    const old = JSON.stringify(ui.view);
    take(r);
    if (JSON.stringify(ui.view) !== old) rerender();
  }
  async function run(key, fn) {
    if (ui.busy) return null;
    ui.busy = key;
    ui.error = "";
    rerender();
    let r = null;
    const id = ui.projectId;
    try {
      r = await fn();
      if (id === ui.projectId && r?.gate !== undefined) {
        asked++;
        take(r);
      }
    } catch (e) {
      if (id === ui.projectId) ui.error = e.message || "That did not work";
    }
    ui.busy = null;
    rerender();
    refresh();
    return r;
  }
  const proofText = (p) => {
    const m = ui.view?.contract.pillars.find((x) => x.id === p.id)?.candidates.find((c) => c.id === p.methodId);
    return `Prove "${p.title}"${m ? ` with the method "${m.title}"` : ""}: build only its hardest case as the proof job.`;
  };
  const post = (action, body) => api(`${base()}/${action}`, body);

  // Keeping or merging the code is its own decision. It never opens the gate (MTH-08).
  function accept(action) {
    const { job, waxSeal } = ui.view;
    const unverified = action === "merge" && waxSeal?.status === "unverified";
    return confirmBox({
      title: action === "merge" ? "Merge the systems code only?" : job.isolated ? "Keep the branch?" : "Keep these changes?", ok: action === "merge" ? "Merge Code Only" : "Keep", danger: action === "merge",
      text: action === "merge" ? `The job's code is merged into your project branch.${unverified ? " No project check ran, so nothing has proven that it builds." : ""} This proves nothing about the hard parts: scaling stays locked, and no plan item is ticked.` : "The work stays as it is. The proof gate stays closed.",
    }).then((ok) => ok && run(action, async () => {
      await api(`/api/v2/studio/jobs/${encodeURIComponent(job.id)}/accept`, { action, ...(action === "merge" ? { confirmQualityUnproven: true } : {}), ...(unverified ? { confirmUnverified: true } : {}) });
      toast(action === "merge" ? "Code merged. The proof gate stays closed." : "Work kept", { ms: 2600 });
      return api(base());
    }));
  }
  function pivot(p) {
    return confirmBox({
      title: "Switch the method?", ok: "Switch Method", danger: false,
      text: `${p.nextMethod ? `"${p.title}" continues with "${p.nextMethod.title}".` : `The contract names no other method for "${p.title}", so a new one has to be found first.`} The old method is not tried again. Finished work is saved, and exceptions you allowed for this contract end.`,
    }).then((ok) => ok && run("pivot", () => post("pivot", { pillarId: p.id })).then((r) => {
      if (!r?.result) return;
      prefill(r.result.methodId ? proofText({ ...p, methodId: r.result.methodId }) : `Find another method for "${p.title}". The old one failed the proof. Research only, build nothing yet.`);
      const open = r.job && jobPhase(r.job) === "review"; // one job at a time: the finished one has to be decided first
      toast(open ? "Method switched. Merge or keep the finished job, then send the message to start the new proof." : "Method switched. Send the message to start the new proof.", { ms: 4200 });
    }));
  }
  function goOn(p) {
    return confirmBox({
      title: "Continue without proof?", ok: "Continue Without Proof", danger: true,
      text: `"${p.title}" stays marked as accepted_unproven: work on it may go on, but it never counts as PASS. You can still prove it later, and you can take this back in the list of exceptions.`,
    }).then((ok) => ok && run("continue", () => post("grant-exception", { predicateId: "user_continue_unproven", pillarId: p.id })).then((r) => { if (r?.result)
      toast(r.gate?.open ? "Work may go on. The part stays marked as not proven." : "Accepted without proof. Another part still keeps the gate closed.", { ms: 3200 }); }));
  }
  const readFile = (file) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("The picture could not be read"));
    r.readAsDataURL(file);
  });
  return {
    ui, load,
    cards(threadId) {
      const { projectId, job } = getContext();
      if (projectId !== ui.projectId) {
        load(projectId);
        return [];
      }
      const html = pivotCardHtml({ view: ui.view, threadId, job, threadBusy: Boolean(isBusy(threadId)), busy: ui.busy, error: ui.error, urlOf, dismissedKey: ui.dismissedKey });
      return html ? [html] : [];
    },
    onChange(e) {
      const f = e.target.closest?.("[data-pv-file]");
      const file = f?.files?.[0];
      const p = ui.view && focusPillar(ui.view);
      if (!file || !p) return false;
      run("capture", async () => post("user-capture", { pillarId: p.id, dataUrl: await readFile(file) }));
      return true;
    },
    onClick(e) {
      const at = (s) => e.target.closest(s);
      const p = ui.view && focusPillar(ui.view);
      if (!p) return false;
      const frame = at("[data-pv-frame]");
      if (frame) {
        openImage(frame.dataset.pvFrame, frame);
        return true;
      }
      if (ui.busy) return true;
      if (at("[data-pv-dismiss]")) {
        ui.dismissedKey = at("[data-pv-dismiss]").dataset.pvDismiss || null;
        rerender();
        return true;
      }
      if (at("[data-pv-approve]")) {
        run("approve", () => post("approve-proof", { pillarId: p.id, ...(p.captureHash ? { captureHash: p.captureHash } : {}) })).then((r) => { if (r?.result)
          toast(r.gate?.open ? "Proof approved. Scaling is unlocked." : "Proof approved", { ms: 2600 }); });
        return true;
      }
      if (at("[data-pv-pivot]")) {
        pivot(p);
        return true;
      }
      if (at("[data-pv-continue]")) {
        goOn(p);
        return true;
      }
      if (at("[data-pv-start]")) {
        prefill(proofText(p));
        return true;
      }
      if (at("[data-pv-keep]")) {
        accept("keep");
        return true;
      }
      if (at("[data-pv-merge]")) {
        accept("merge");
        return true;
      }
      if (at("[data-pv-target]")) {
        prefill(`Change the target of "${p.title}": `);
        return true;
      }
      const rev = at("[data-pv-revoke]");
      if (rev) {
        run("revoke", () => post("revoke-exception", { grantId: rev.dataset.pvRevoke }));
        return true;
      }
      const allow = at("[data-pv-allow]");
      if (allow) {
        run("allow", () => post("grant-exception", { predicateId: allow.dataset.pvAllow, pillarId: p.id })).then((r) => { if (r?.result)
          toast("Allowed. Run the Wax Seal again to take the proof.", { ms: 3200 }); });
        return true;
      }
      return false;
    },
  };
}
