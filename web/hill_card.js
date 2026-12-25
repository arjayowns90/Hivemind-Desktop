// v2.6.0 Studio cards inside the chat: Honey Climb proposal (needs the user's own Arm click), the live scorecard with
// Ever-Buzz (∞), the first-render check-in, the checkpointed file picker and the finished-job card (Merge / Keep / Council).
// Every number on a card comes from the server's measurements; a missing value is shown as missing, never estimated.
// The *Html functions are pure strings (unit-tested in Node); createStudioCards() owns the small UI state and clicks.
import { esc } from "./api.js";
import { isRunLive } from "./bees_panel.js";
import { councilQuoteHtml } from "./studio_council_view.js";
import { arr } from "./shared_utils.js";

const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
const isNum = (v) => v !== null && v !== "" && v !== undefined && Number.isFinite(Number(v));
/** A measured value may arrive as a number or as { value | median }. */
const val = (v) => (v && typeof v === "object" ? v.median ?? v.value ?? null : v ?? null);
export const fmtNum = (v) => { const n = Number(v); return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(Math.abs(n) >= 100 ? 1 : 2))); };
const withUnit = (v, unit) => `${fmtNum(v)}${unit ? ` ${unit}` : ""}`;
const cmdText = (c) => (typeof c === "string" ? c : [c?.cmd, ...arr(c?.args)].filter((x) => x != null && x !== "").join(" "));

/** Real change from baseline to best, or null when either was not measured. { pct, better }. */
export function climbDelta(c) {
  const a = val(c?.baseline); const b = val(c?.best);
  if (!isNum(a) || !isNum(b) || Number(a) === 0) return null;
  const pct = ((Number(b) - Number(a)) / Math.abs(Number(a))) * 100;
  return { pct, better: c.direction === "higher" || c.direction === "max" || c.direction === "up" ? pct > 0 : pct < 0 };
}
/** How far baseline -> target the best result got (0-100), or null without all three numbers. */
export function climbProgress(c) {
  const a = val(c?.baseline); const b = val(c?.best); const t = val(c?.target);
  if (!isNum(a) || !isNum(b) || !isNum(t) || Number(a) === Number(t)) return null;
  return Math.max(0, Math.min(100, ((Number(b) - Number(a)) / (Number(t) - Number(a))) * 100));
}

const LIVE = new Set(["running", "resting", "working", "waiting", "planning", "reviewing", "queued", "starting", "finishing"]);
const PAUSED = new Set(["paused_on_restart", "parked", "paused"]);
const CLOSED = new Set(["accepted", "merged", "kept", "cancelled", "closed", "orphaned"]);
/** "live" | "paused" | "failed" | "closed" | "review" (finished, waiting for the user) | "none" */
export function jobPhase(job) {
  if (!job?.id) return "none";
  if (LIVE.has(job.status)) return "live";
  if (PAUSED.has(job.status)) return "paused";
  if (CLOSED.has(job.status) || job.acceptedAt) return "closed";
  return job.status === "failed" ? "failed" : "review";
}
/** Is the run waiting for the user to look at its first picture? */
export const isGateWaiting = (c) => Boolean(c) && !c.awaitingArm && (c.awaitingDecision === true || c.pendingGate === true || ["waiting", "waiting_user", "first_render", "awaiting_decision"].includes(c.status));

const card = (cls, inner, label) => `<div class="msg hs-card-row"><section class="hs-card ${cls}" role="group" aria-label="${esc(label)}">${inner}</section></div>`;
const li = (label, html) => `<li><b>${label}:</b> ${html}</li>`;
const code = (s) => `<code>${esc(s)}</code>`;

export function climbArmCardHtml({ climb, dept = null, consent = false, busy = false, error = "" } = {}) {
  const p = climb?.proposal || {}; const spec = p.spec || {}; const v = spec.verifier || null; const owns = arr(spec.owns); const lim = spec.limits || {};
  const unit = v?.unit || climb?.unit || ""; const target = v?.target ?? val(climb?.target);
  const lower = !["higher", "max", "up"].includes(v?.direction || climb?.direction || "lower");
  const rows = [];
  if (isNum(target)) rows.push(li("Target", `${esc(lower ? "≤" : "≥")} ${esc(withUnit(target, unit))} <span class="muted">(${lower ? "lower" : "higher"} is better)</span>`));
  if (v) rows.push(li("Verifier", `${code(cmdText(v))} <span class="muted">measured by Hivemind, not by the bee</span>`));
  if (spec.reference?.path) rows.push(li("Visual reference", `${code(spec.reference.path)} <span class="muted">you check the first render before it goes on</span>`));
  if (spec.capture) rows.push(li("Render command", code(cmdText(spec.capture))));
  rows.push(li("Guards", arr(spec.guards).length ? spec.guards.map((g) => code(cmdText(g))).join(" ") : `<span class="muted">none declared</span>`));
  rows.push(li("Named files (hands off while it runs)", owns.length ? owns.map(code).join(" ") : `<span class="hs-bad">none listed, so this cannot be armed</span>`));
  rows.push(li("Caps", esc([lim.attempts ? `${lim.attempts} attempts max` : "", lim.plateau ? `stop after ${lim.plateau} without a gain` : "", lim.maxMinutes ? `${lim.maxMinutes} min` : "", lim.maxLaunches ? `${lim.maxLaunches} AI launches` : ""].filter(Boolean).join(" · ") || "server defaults")));
  const ready = Boolean(owns.length && p.revisionHash && climb?.runId);
  const again = climb?.reason ? `<p class="hs-warn">${esc(climb.reason)} Check it and arm it again.</p>` : "";
  return card("arm", `<header><b>🍯 Honey Climb Proposed${dept ? ` — ${esc(dept.name)}` : ""}</b><span class="hs-chip warn">Requires Your Arm</span></header>`
    + `<div class="hs-card-b">${again}<p class="hs-goal">${esc(spec.title || spec.goal || climb?.goal || "Measured improvement")}</p>${spec.title && spec.goal ? `<p class="muted">${esc(spec.goal)}</p>` : ""}<ul>${rows.join("")}</ul>`
    + `<label class="hs-consent"><input type="checkbox" data-climb-consent="${esc(climb?.runId)}"${consent ? " checked" : ""}${ready ? "" : " disabled"}> I will leave the named files alone while it runs. An edit I make there may be rolled back; a copy is kept.</label>`
    + `${!p.revisionHash ? `<div class="hs-err">This proposal has no revision stamp yet, so it cannot be armed.</div>` : ""}${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div>`
    + `<footer><button type="button" class="btn sm" data-climb-decision="stop" data-run-id="${esc(climb?.runId)}">Skip</button><button type="button" class="btn sm primary" data-climb-arm="${esc(climb?.runId)}"${ready && consent && !busy ? "" : " disabled"}>${busy ? "Arming…" : "Arm &amp; Start Climb"}</button></footer>`, "Honey Climb proposal");
}

const stopButtons = (kind, id, after) => `<button type="button" class="btn sm hs-after" data-job-stop="after_cycle" data-run-kind="${kind}" data-run-id="${esc(id)}"${after ? " disabled" : ""}>${after ? "Stopping after this cycle" : "Stop after this cycle"}</button><button type="button" class="btn sm danger" data-job-stop="now" data-run-kind="${kind}" data-run-id="${esc(id)}">Stop job now</button>`;

/** Live numbers of a running climb and / or marathon. */
export function scorecardHtml({ climb = null, everBuzz = null, dept = null } = {}) {
  const c = isRunLive(climb) ? climb : null; const eb = isRunLive(everBuzz) ? everBuzz : null;
  if (!c && !eb) return "";
  const title = [c ? "🍯 Honey Climb" : "", eb ? "🐝 Ever-Buzz (∞)" : ""].filter(Boolean).join(" + ");
  let body = "";
  if (c) {
    const a = val(c.baseline); const b = val(c.best); const d = climbDelta(c); const prog = climbProgress(c); const t = val(c.target);
    const history = arr(c.history).slice(-8);
    body += `<p class="hs-score"><b>${esc(c.goal || "Climb")}</b> ${isNum(a) ? esc(fmtNum(a)) : "—"} → ${isNum(b) ? esc(withUnit(b, c.unit)) : "not measured yet"}${d ? ` <span class="hs-chip ${d.better ? "ok" : "bad"}">${d.pct > 0 ? "+" : ""}${esc(d.pct.toFixed(1))}%</span>` : ""}${isNum(t) ? ` <span class="muted">· Target ${["higher", "max", "up"].includes(c.direction) ? "≥" : "≤"} ${esc(withUnit(t, c.unit))}</span>` : ""}</p>`
      + (prog == null ? "" : `<div class="hs-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(prog)}" aria-label="Distance to the target"><i style="width:${prog.toFixed(1)}%"></i></div>`)
      + `<div class="hs-chips">${isNum(a) ? `<span class="hs-chip">Base ${esc(withUnit(a, c.unit))}</span>` : ""}${history.map((h) => { const kept = h.kept ?? h.keep; const m = val(h.median ?? h.value); return `<span class="hs-chip ${kept ? "ok" : "bad"}">${kept ? "✓" : "✕"} #${int(h.attempt)}${isNum(m) ? ` ${esc(withUnit(m, c.unit))}` : ""} ${kept ? "kept" : "reverted"}</span>`; }).join("")}`
      + `<span class="hs-chip">Attempt ${int(c.attempt)}/${int(c.maxAttempts)}</span>${int(c.maxPlateau) ? `<span class="hs-chip">No gain ${int(c.plateau)}/${int(c.maxPlateau)}</span>` : ""}${c.guardsOk === true ? `<span class="hs-chip ok">Guards ✓</span>` : c.guardsOk === false ? `<span class="hs-chip bad">Guards ✕</span>` : ""}</div>`;
  }
  if (eb) {
    const hours = Number(eb.deadlineAt) > Number(eb.startedAt) ? (eb.deadlineAt - eb.startedAt) / 3600000 : 0;
    const cond = typeof eb.stopCondition === "string" ? eb.stopCondition : eb.stopCondition?.label || (eb.stopCondition?.check ? cmdText(eb.stopCondition.check) : eb.stopCondition?.type || "");
    body += `<div class="hs-buzz${eb.resting ? " resting" : ""}" data-everbuzz><b>${eb.resting ? "Resting (0 tokens)" : "Buzzing"}</b>${eb.resting && eb.restReason ? ` <span>${esc(eb.restReason)}</span>` : ""}<div class="muted">${Number(eb.startedAt) ? `<span data-elapsed="${esc(eb.startedAt)}">…</span>${hours ? ` of ${esc(fmtNum(hours))}h` : ""} · ` : ""}Cycle ${int(eb.cycle)}/${int(eb.maxCycles)}${isNum(eb.fiveHPct) ? ` · 5h quota ${Math.round(Number(eb.fiveHPct))}% of ${int(eb.fiveHCeiling) || 70}% ceiling` : ""}</div>${cond ? `<div class="muted">Stops when: ${esc(cond)}</div>` : ""}</div>`;
  }
  const main = eb ? ["ever_buzz", eb] : ["honey_climb", c];
  return card("score", `<header><b>${title}${dept ? ` — ${esc(dept.name)}` : ""}</b><span class="hs-chip ok">Live Scorecard</span></header><div class="hs-card-b">${body}</div><footer>${stopButtons(main[0], main[1].runId, main[1].stopAfterCycle)}</footer>`, "Live scorecard");
}

/** First picture of a visual climb: nothing continues until the user looked at it. */
export function firstRenderCardHtml({ climb, dept = null, imageUrl = "", busy = false, error = "" } = {}) {
  // nobody can confirm a picture they cannot see (M9): without one the climb can only be ended
  const b = (action, label, cls = "") => `<button type="button" class="btn sm ${cls}" data-climb-decision="${action}" data-run-id="${esc(climb?.runId)}"${busy || (action === "continue" && !imageUrl) ? " disabled" : ""}>${label}</button>`;
  return card("gate", `<header><b>🍯 First render is ready${dept ? ` — ${esc(dept.name)}` : ""}</b><span class="hs-chip warn">Waiting for your eyes</span></header><div class="hs-card-b"><p>Does this look like the right thing? The climb is paused and uses no tokens until you decide.</p>${imageUrl ? `<img class="hs-render" src="${esc(imageUrl)}" alt="First render of this climb">` : `<p class="hs-warn">The first picture could not be shown, so you cannot confirm that it looks right. Finish here or stop the job.</p>`}${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div><footer>${b("stop", "Stop job now", "danger")}${b("approve", "Good enough, finish")}${b("continue", "Looks right, keep climbing", "primary")}</footer>`, "First render check-in");
}

const kb = (n) => (isNum(n) ? (Number(n) >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : Number(n) >= 1024 ? `${Math.round(n / 1024)} KB` : `${int(n)} B`) : "—");
/** Before / after file picker of a checkpointed workspace. Nothing is preselected; nothing selected means nothing is written. */
export function restoreCardHtml({ snapshotId, diff = null, selected = new Set(), loading = false, error = "", busy = false, result = null, open = false, live = false } = {}) {
  const head = `<header><b>Changed during this run (by the bee or by you)</b><span class="hs-chip">Checkpointed workspace</span></header>`;
  if (!open) return card("restore", `${head}<div class="hs-card-b"><p class="muted">Copies of the department's files were saved before this run. You can look at what changed and put back individual files.</p></div><footer><button type="button" class="btn sm" data-restore-open="${esc(snapshotId)}">Review changed files</button></footer>`, "Changed files");
  const rows = arr(diff?.changedInOwns); const outside = arr(diff?.outsideChanges); const sel = selected instanceof Set ? selected : new Set(arr(selected));
  const n = rows.filter((r) => sel.has(r.relPath)).length;
  const skipped = arr(result?.skipped);
  const body = loading ? `<p class="muted">Comparing files…</p>` : error && !diff ? "" : !rows.length ? `<p class="muted">No file in this department's folders changed.</p>`
    : `<div class="hs-files" data-keep-scroll="restore">${rows.map((r) => `<label class="hs-file"><input type="checkbox" data-restore-file="${esc(r.relPath)}"${sel.has(r.relPath) ? " checked" : ""}${busy ? " disabled" : ""}><span class="hs-chip ${r.status === "added" ? "ok" : r.status === "deleted" ? "bad" : ""}">${esc(r.status)}</span><code>${esc(r.relPath)}</code><small>${r.status === "added" ? "not there before" : kb(r.beforeSize)} → ${r.status === "deleted" ? "deleted" : kb(r.afterSize)}</small></label>`).join("")}</div><p class="muted">Ticked files go back to the copy saved before the run${rows.some((r) => r.status === "added") ? "; a ticked new file is removed" : ""}. Files you do not tick stay exactly as they are.</p>${live ? `<p class="hs-note">The job is still running. You can look now and put files back once it has stopped.</p>` : ""}`;
  return card("restore", `${head}<div class="hs-card-b">${body}${outside.length ? `<details><summary>${outside.length}${diff.outsideTruncated ? "+" : ""} more changed outside this department's folders</summary><div class="hs-files">${outside.slice(0, 200).map((r) => `<div class="hs-file"><span class="hs-chip">${esc(r.status)}</span><code>${esc(r.relPath)}</code></div>`).join("")}</div><p class="muted">These were not copied beforehand, so they cannot be put back here.</p></details>` : ""}${int(diff?.expectedChurnCount) ? `<p class="muted">${int(diff.expectedChurnCount)} build and cache files also changed (normal).</p>` : ""}`
    + `${result ? `<div class="${skipped.length ? "hs-err" : "hs-ok"}">${result.status === "nothing_selected" ? "Nothing was selected, so nothing was written." : `${int(Array.isArray(result.restored) ? result.restored.length : result.restored)} restored${skipped.length ? `, ${skipped.length} skipped` : ""}.`}${skipped.map((s) => `<div><code>${esc(s.relPath)}</code> ${esc(s.reason || "changed again after you reviewed it")}</div>`).join("")}</div>` : ""}${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div>`
    + `<footer><button type="button" class="btn sm" data-restore-close>Close</button><button type="button" class="btn sm" data-restore-open="${esc(snapshotId)}"${loading || busy ? " disabled" : ""}>Compare again</button><button type="button" class="btn sm danger" data-restore-run="${esc(snapshotId)}"${n && !busy && !live ? "" : " disabled"}>${busy ? "Restoring…" : n ? `Restore ${n} selected ${n === 1 ? "file" : "files"}` : "Restore selected files"}</button></footer>`, "Changed files");
}

export function waxSealText(w) {
  if (w?.status === "running") return "Checking build, tests and guards…";
  if (w?.status === "passed") return `${w.summary || "Passed"} ✓`;
  if (w?.status === "failed") return `${w.summary || "Failed"} ✕`;
  if (w?.status === "unverified") return "Unverified: no check ran";
  return w?.summary || "Ready";
}

/** The job is finished: certify, accept, or ask the council first. */
export function jobReviewCardHtml({ job, busy = false, error = "", quote = null } = {}) {
  const w = job?.waxSeal || { status: "idle" }; const id = esc(job?.id); const isolated = job?.workspace !== "in_place_checkpointed"; const dis = busy ? " disabled" : "";
  const outside = arr(job?.outsideChanges); const outN = Math.max(int(job?.outsideCount), outside.length); const skipped = arr(w.skipped);
  const proof = w.status === "passed" ? "" : w.status === "unverified" ? `<p class="hs-warn">No project check ran, so nothing proves that this work builds.${skipped.length ? ` Not run: ${esc(skipped.join("; "))}.` : ""} Look at the changes yourself before you accept them.</p>` : `<p class="muted">This work is not certified yet. Run the Wax Seal to build and test it before you accept it.</p>`;
  const stray = outN ? `<div class="hs-warn"><b>${outN} ${outN === 1 ? "file" : "files"} outside the working department's folders also changed during this run</b>, by a bee or by you. Nothing was put back.<div class="hs-chips">${outside.slice(0, 6).map((f) => code(typeof f === "string" ? f : f?.relPath)).join("")}${outN > Math.min(6, outside.length) ? `<span class="muted">+${outN - Math.min(6, outside.length)} more</span>` : ""}</div></div>` : "";
  return card("review", `<header><b>Studio job finished</b><span class="hs-chip ${w.status === "passed" ? "ok" : w.status === "failed" ? "bad" : w.status === "unverified" ? "warn" : ""}">🍯 Wax Seal: ${esc(waxSealText(w))}</span></header><div class="hs-card-b"><p>${int(job?.pollenTotal) ? `${int(job?.pollenDone)} of ${int(job?.pollenTotal)} tasks done · ` : ""}${int(job?.launchesUsed)}/${int(job?.launchesMax) || 24} AI launches used.</p>${proof}${stray}${quote ? councilQuoteHtml(quote) : ""}${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div>`
    + `<footer><button type="button" class="btn sm" data-council-audit="${id}"${dis}>Run Council Audit</button><button type="button" class="btn sm" data-job-seal="${id}"${busy || w.status === "running" ? " disabled" : ""}>Run 🍯 Wax Seal</button>${isolated ? `<button type="button" class="btn sm" data-job-accept="keep" data-job-id="${id}"${dis}>Keep branch</button><button type="button" class="btn sm primary" data-job-accept="merge" data-job-id="${id}"${dis}>Merge</button>` : `<button type="button" class="btn sm primary" data-job-accept="keep" data-job-id="${id}"${dis}>Keep changes</button>`}</footer>`, "Finished job");
}

export function pausedJobCardHtml({ job, busy = false, error = "" } = {}) {
  const why = job?.reason || (job?.status === "paused_on_restart" ? "Hivemind was restarted while it was running." : "It is parked.");
  return card("paused", `<header><b>Studio job paused</b><span class="hs-chip warn">Nothing is running</span></header><div class="hs-card-b"><p>${esc(why)} It only goes on when you say so.</p>${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div><footer><button type="button" class="btn sm danger" data-job-stop="now" data-run-kind="studio" data-run-id="${esc(job?.id)}">Stop job now</button><button type="button" class="btn sm primary" data-job-resume="${esc(job?.id)}"${busy ? " disabled" : ""}>Resume job</button></footer>`, "Paused job");
}

export const isBuzzPaused = (r) => Boolean(r) && PAUSED.has(r.status);
const BUZZ_PAUSE_TEXT = { quota: "It reached its quota limit.", update_hold: "Hivemind was updated while it was running.", shutdown: "Hivemind was closed while it was running.", wind_down: "Wind Down was switched on, so nothing new was started." };
/** A paused climb, with or without a Studio job around it. Only this button starts it again (PST-01). */
export function pausedClimbCardHtml({ climb: c, dept = null, busy = false, error = "" } = {}) {
  const why = BUZZ_PAUSE_TEXT[c?.reason] || (c?.status === "paused_on_restart" ? "Hivemind was restarted while it was running." : c?.reason && /\s/.test(c.reason) ? c.reason : "It is parked."); const id = esc(c?.runId); const b = val(c?.best);
  return card("paused", `<header><b>🍯 Honey Climb paused${dept ? ` — ${esc(dept.name)}` : ""}</b><span class="hs-chip warn">Nothing is running</span></header><div class="hs-card-b"><p class="hs-goal">${esc(c?.goal || "")}</p><p>${esc(why)} It only goes on when you say so.</p><p class="muted">Resume starts from the best checkpoint${isNum(b) ? ` (${esc(withUnit(b, c.unit))})` : ""}. An attempt that was not finished is set aside in the climb's git history, not mixed in. Attempts, launches, quota and time already used keep counting.</p>`
    + `<div class="hs-chips"><span class="hs-chip">Attempt ${int(c?.attempt)}/${int(c?.maxAttempts)}</span>${int(c?.launchesMax) ? `<span class="hs-chip">${int(c.launchesUsed)}/${int(c.launchesMax)} AI launches</span>` : ""}${c?.branch ? `<span class="hs-chip">⎇ ${esc(c.branch)}</span>` : ""}</div>${c?.setAside?.commit ? `<p class="muted">Last set aside: ${code(String(c.setAside.commit).slice(0, 10))}</p>` : ""}${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div>`
    + `<footer><button type="button" class="btn sm danger" data-job-stop="now" data-run-kind="honey_climb" data-run-id="${id}"${busy ? " disabled" : ""}>Stop job now</button><button type="button" class="btn sm primary" data-climb-decision="continue" data-run-id="${id}"${busy ? " disabled" : ""}>${busy ? "Resuming…" : "Resume Honey Climb"}</button></footer>`, "Paused Honey Climb");
}
/** Is this climb parked, waiting for the user's Resume? */
export const isClimbPaused = (c) => Boolean(c) && !c.awaitingArm && PAUSED.has(c.status);
/** A paused marathon. Only this button starts it again: no timer, protocol change or restart does. */
export function pausedBuzzCardHtml({ run, dept = null, busy = false, error = "", now = Date.now() } = {}) {
  const why = BUZZ_PAUSE_TEXT[run?.reason] || (run?.status === "paused_on_restart" ? "Hivemind was restarted while it was running." : "It is parked.");
  const over = Number(run?.deadlineAt) > 0 && now >= Number(run.deadlineAt); const id = esc(run?.runId);
  return card("paused", `<header><b>🐝 Ever-Buzz (∞) paused${dept ? ` — ${esc(dept.name)}` : ""}</b><span class="hs-chip warn">Nothing is running</span></header><div class="hs-card-b"><p class="hs-goal">${esc(run?.goal || "")}</p><p>${esc(why)} ${over ? "Its time limit has passed, so it cannot go on." : "It only goes on when you say so. The quota and the stop check are read again first."}</p><div class="muted">Cycle ${int(run?.cycle)}/${int(run?.maxCycles)} · The time limit keeps counting while it is paused.</div>${error ? `<div class="hs-err">${esc(error)}</div>` : ""}</div>`
    + `<footer><button type="button" class="btn sm danger" data-job-stop="now" data-run-kind="ever_buzz" data-run-id="${id}">Stop job now</button>${over ? "" : `<button type="button" class="btn sm primary" data-buzz-resume="${id}"${busy ? " disabled" : ""}>${busy ? "Resuming…" : "Resume Ever-Buzz"}</button>`}</footer>`, "Paused Ever-Buzz");
}

/** Small form behind "Start Ever-Buzz (∞)…": a marathon always needs a stop rule and stays inside the server's ceilings. */
export function everBuzzFormHtml({ deptName = "" } = {}) {
  return `<form class="modal small hs-buzzform" role="dialog" aria-modal="true" aria-label="Start Ever-Buzz"><h3>🐝 Ever-Buzz (∞)${deptName ? ` — ${esc(deptName)}` : ""}</h3><p class="modal-text">Works in cycles until your stop check passes. It rests with 0 tokens between checks and always ends at the limits below.</p>`
    + `<label class="field">Goal<input type="text" name="goal" required maxlength="2000" placeholder="e.g. Get every combat test passing"></label><label class="field">Stop when this program exits cleanly<input type="text" name="cmd" required maxlength="400" placeholder="node"></label><label class="field">Its arguments, one per line<textarea name="args" rows="3" maxlength="4000" placeholder="--test&#10;tests/combat.test.mjs"></textarea></label>`
    + `<div class="hs-row3"><label class="field">Max hours<input type="number" name="hours" min="1" max="12" value="4" required></label><label class="field">Max cycles<input type="number" name="cycles" min="1" max="12" value="12" required></label><label class="field">5h quota ceiling %<input type="number" name="ceiling" min="10" max="70" value="70" required></label></div>`
    + `<div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">Start</button></div></form>`;
}

/** All cards for one thread, newest concern last. */
export function studioChatCards({ enabled = false, job = null, departments = [], threadId = null, threadBusy = false, ui = {}, imageUrlOf = () => "" } = {}) {
  // the file picker of one ordinary bee (not the Studio job's own): shown because the user opened it, in that chat only
  const r = ui.restore; const own = r?.open && r.snapshotId !== job?.snapshotId && (!r.threadId || !threadId || r.threadId === threadId) ? [restoreCardHtml({ ...r })] : [];
  if (!enabled || !job || (job.threadId && threadId && job.threadId !== threadId)) return own;
  const c = job.climb; const deptOf = (r) => (r?.deptId ? arr(departments).find((d) => d.id === r.deptId) : arr(departments).find((d) => d.status === "climb")) || null;
  const phase = jobPhase(job); const out = [];
  const flag = (k) => ({ busy: ui.busy === k, error: ui.errors?.[k] || "" });
  if (c?.awaitingArm) out.push(climbArmCardHtml({ climb: c, dept: deptOf(c), consent: ui.consent === `${c.runId}:${c.proposal?.revisionHash || ""}`, ...flag(`arm:${c.runId}`) }));
  else if (isGateWaiting(c)) out.push(firstRenderCardHtml({ climb: c, dept: deptOf(c), imageUrl: imageUrlOf(c), ...flag(`gate:${c.runId}`) }));
  const score = phase === "paused" || phase === "closed" ? "" : scorecardHtml({ climb: isGateWaiting(c) ? null : c, everBuzz: job.everBuzz, dept: deptOf(c) || deptOf(job.everBuzz) });
  if (score) out.push(score);
  // v2.10.3 (HST-13): "paused" and "finished" cards say that nothing runs, so they wait while this chat works. Cards that need
  // a decision to go on (arm, first render) and a file picker the user opened stay.
  if (isBuzzPaused(job.everBuzz) && !threadBusy) out.push(pausedBuzzCardHtml({ run: job.everBuzz, dept: job.everBuzz.deptId ? deptOf(job.everBuzz) : null, ...flag(`buzz:${job.everBuzz.runId}`) }));
  if (isClimbPaused(c) && !threadBusy) out.push(pausedClimbCardHtml({ climb: c, dept: c.deptId ? deptOf(c) : null, ...flag(`gate:${c.runId}`) }));
  if (phase === "paused" && !threadBusy) out.push(pausedJobCardHtml({ job, ...flag(`job:${job.id}`) }));
  if (job.snapshotId && job.workspace === "in_place_checkpointed" && ((phase !== "live" && !threadBusy) || (ui.restore?.open && ui.restore?.snapshotId === job.snapshotId)) && job.status !== "orphaned") out.push(restoreCardHtml({ live: phase === "live", snapshotId: job.snapshotId, ...(ui.restore?.snapshotId === job.snapshotId ? ui.restore : {}) }));
  if (phase === "review" && !threadBusy && !c?.awaitingArm && !score) out.push(jobReviewCardHtml({ job, quote: ui.quote?.jobId === job.id ? ui.quote : null, ...flag(`job:${job.id}`) }));
  out.push(...own);
  return out;
}

/**
 * UI state + clicks of the chat cards. deps: { api, toast, confirmBox, getContext() -> { projectId, threadId, enabled, job,
 * departments }, rerender(), refresh(), openCouncil(runId), imageUrlOf(climb) }.
 */
export function createStudioCards({ api, toast, confirmBox, getContext, isBusy = () => false, rerender, refresh = () => {}, openCouncil = () => {}, imageUrlOf = () => "" }) {
  const ui = { consent: null, busy: null, errors: {}, restore: null, quote: null };
  async function run(key, fn, okText) {
    if (ui.busy) return false;
    ui.busy = key; delete ui.errors[key]; rerender();
    let ok = false;
    try { await fn(); ok = true; if (okText) toast(okText, { ms: 2000 }); } catch (e) { ui.errors[key] = e.message || "That did not work"; }
    ui.busy = null; rerender(); if (ok) refresh();
    return ok;
  }
  /** Shared by the chat cards, the Bees panel and the Studio tab. kind: studio | honey_climb | ever_buzz. */
  async function stopRun(kind, id, mode) {
    if (!id) return;
    if (mode === "now" && !(await confirmBox({ title: "Stop this job now?", text: "The bees working on this job are stopped right away. Work that was not finished in this cycle is lost.", ok: "Stop job now" }))) return;
    try {
      if (kind === "ever_buzz") await api(`/api/v2/ever-buzz/${encodeURIComponent(id)}/stop`, { mode });
      // always the climb's own route: a Studio job in the same project is a different engine and must not be stopped instead
      else if (kind === "honey_climb") await api(`/api/v2/honey-climb/${encodeURIComponent(id)}/decision`, { action: "stop", ...(mode === "after_cycle" ? { mode } : {}) });
      else await api(`/api/v2/studio/jobs/${encodeURIComponent(id)}/stop`, { mode });
      toast(mode === "now" ? "Stopping the job" : "It will stop after this cycle", { ms: 2200 }); refresh();
    } catch (e) { toast(`Stop failed: ${e.message}`, { error: true }); }
  }
  async function loadDiff(snapshotId) {
    ui.restore = { snapshotId, threadId: getContext().threadId || null, open: true, loading: true, selected: new Set(), diff: null }; rerender();
    const mine = ui.restore;
    try { mine.diff = await api(`/api/v2/studio/snapshots/${encodeURIComponent(snapshotId)}/diff`); } catch (e) { mine.error = `The files could not be compared: ${e.message}`; }
    mine.loading = false; if (ui.restore === mine) rerender();
  }
  async function restore() {
    const r = ui.restore; if (!r?.diff || r.busy) return;
    const rows = arr(r.diff.changedInOwns).filter((x) => r.selected.has(x.relPath)); if (!rows.length) return;
    if (!(await confirmBox({ title: `Restore ${rows.length} ${rows.length === 1 ? "file" : "files"}?`, text: "Each ticked file is replaced by the copy saved before the run, including edits you made to it yourself since then. A file that changed again after this comparison is skipped.", ok: "Restore" }))) return;
    r.busy = true; r.error = ""; r.result = null; rerender();
    try {
      r.result = await api(`/api/v2/studio/snapshots/${encodeURIComponent(r.snapshotId)}/restore`, { selectedPaths: rows.map((x) => x.relPath), expectedHashes: Object.fromEntries(rows.map((x) => [x.relPath, x.afterHash ?? null])) });
      r.diff = await api(`/api/v2/studio/snapshots/${encodeURIComponent(r.snapshotId)}/diff`).catch(() => r.diff); r.selected = new Set();
    } catch (e) { r.error = `Restore failed: ${e.message}`; }
    r.busy = false; rerender();
  }
  async function quote(jobId) {
    const { projectId } = getContext(); ui.quote = { jobId, loading: true }; rerender();
    try { ui.quote = { jobId, estimate: await api("/api/v2/council/estimate", { projectId }) }; } catch (e) { ui.quote = { jobId, error: `No quote: ${e.message}` }; }
    rerender();
  }
  async function startAudit() {
    const { projectId, threadId, job } = getContext(); if (!ui.quote?.estimate || ui.quote.busy || ui.quote.jobId !== job?.id) return;
    ui.quote.busy = true; rerender();
    try {
      const r = await api("/api/v2/council/run", { projectId, threadId: threadId || undefined, topic: "Audit the finished Studio job before it is accepted", source: "studio_job", ...(job.integrationHead ? { targetHash: job.integrationHead } : {}) });
      ui.quote = null; openCouncil(r?.run?.id || r?.runId || null);
    } catch (e) { ui.quote = { jobId: job.id, error: `The council did not start: ${e.message}` }; }
    rerender();
  }
  return {
    ui, stopRun, openRestore: loadDiff,
    cards: (threadId) => { const c = getContext(); return studioChatCards({ ...c, threadId, threadBusy: Boolean(isBusy(threadId)), ui, imageUrlOf }); },
    onChange(e) {
      const con = e.target.closest?.("[data-climb-consent]");
      if (con) { const c = getContext().job?.climb; ui.consent = con.checked && c ? `${c.runId}:${c.proposal?.revisionHash || ""}` : null; rerender(); return true; }
      const f = e.target.closest?.("[data-restore-file]");
      if (f && ui.restore) { if (f.checked) ui.restore.selected.add(f.dataset.restoreFile); else ui.restore.selected.delete(f.dataset.restoreFile); rerender(); return true; }
      return false;
    },
    onClick(e) {
      const at = (s) => e.target.closest(s);
      const stop = at("[data-job-stop]"); if (stop) { stopRun(stop.dataset.runKind, stop.dataset.runId, stop.dataset.jobStop); return true; }
      const { job } = getContext(); const c = job?.climb;
      if (at("[data-climb-arm]")) {
        const p = c?.proposal; if (!p?.revisionHash || ui.consent !== `${c.runId}:${p.revisionHash}`) return true;
        run(`arm:${c.runId}`, () => api("/api/v2/honey-climb/arm", { runId: c.runId, spec: p.spec, revisionHash: p.revisionHash, handsOffConsent: true, namedFiles: [...arr(p.spec?.owns)] }), "Honey Climb armed");
        return true;
      }
      const dec = at("[data-climb-decision]");
      if (dec) { run(`${c?.awaitingArm ? "arm" : "gate"}:${dec.dataset.runId}`, () => api(`/api/v2/honey-climb/${encodeURIComponent(dec.dataset.runId)}/decision`, { action: dec.dataset.climbDecision })); return true; }
      const ro = at("[data-restore-open]"); if (ro) { loadDiff(ro.dataset.restoreOpen); return true; }
      if (at("[data-restore-close]")) { ui.restore = null; rerender(); return true; }
      if (at("[data-restore-run]")) { restore(); return true; }
      const res = at("[data-job-resume]"); if (res) { run(`job:${res.dataset.jobResume}`, () => api(`/api/v2/studio/jobs/${encodeURIComponent(res.dataset.jobResume)}/resume`, {}), "Job resumed"); return true; }
      const buzz = at("[data-buzz-resume]"); if (buzz) { run(`buzz:${buzz.dataset.buzzResume}`, () => api(`/api/v2/ever-buzz/${encodeURIComponent(buzz.dataset.buzzResume)}/resume`, {}), "Ever-Buzz resumed"); return true; }
      const seal = at("[data-job-seal]"); if (seal) { run(`job:${seal.dataset.jobSeal}`, () => api(`/api/v2/studio/jobs/${encodeURIComponent(seal.dataset.jobSeal)}/wax-seal`, {}), "Wax Seal started"); return true; }
      const acc = at("[data-job-accept]");
      if (acc) {
        const { jobId, jobAccept: action } = acc.dataset; const seal = job?.waxSeal?.status; const passed = seal === "passed"; const unverified = action === "merge" && seal === "unverified"; const unproven = action === "merge" && Boolean(job?.proofSeal) && !["proven", "accepted_unproven"].includes(job.proofSeal.status); // v2.9.0 (MTH-08)
        const go = () => run(`job:${jobId}`, () => api(`/api/v2/studio/jobs/${encodeURIComponent(jobId)}/accept`, { action, ...(unverified ? { confirmUnverified: true } : {}), ...(unproven ? { confirmQualityUnproven: true } : {}) }), action === "merge" ? "Job merged" : "Job kept");
        if (action !== "merge" && passed) go();
        else confirmBox({ title: action === "merge" ? "Merge this job?" : "Keep this work?", text: `${action === "merge" ? "The job's branch is merged into your project branch." : "The changes stay as they are."}${passed ? "" : unverified ? " The Wax Seal is unverified: no project check ran, so nothing has proven that it builds." : " The Wax Seal has not passed, so nothing has proven that it builds."}${unproven ? " The hard parts are not proven yet: only the code is merged, and scaling stays locked." : ""}`, ok: action === "merge" ? "Merge" : "Keep", danger: !passed }).then((ok) => { if (ok) go(); });
        return true;
      }
      const audit = at("[data-council-audit]"); if (audit) { quote(audit.dataset.councilAudit); return true; }
      if (at("[data-council-cancel]")) { ui.quote = null; rerender(); return true; }
      if (at("[data-council-start]")) { startAudit(); return true; }
      return false;
    },
  };
}
