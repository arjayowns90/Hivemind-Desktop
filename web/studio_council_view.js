// v2.6.0 Studio › Council: the 3-seat collaborative review council. Seats work on ONE shared plan over three rounds
// (propose, critique, vote); this view shows live progress, the raw headcount AND the weighted score side by side, and
// every dissent. A run only ever starts from the user's click on a cost quote (council runs spend High calls).
// The *Html functions are pure strings (unit-tested in Node); createCouncilPane() owns loading and clicks.
import { esc } from "./api.js";

const arr = (v) => (Array.isArray(v) ? v : []);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
export const COUNCIL_ROUNDS = Object.freeze([["1", "Round 1", "Propose"], ["2", "Round 2", "Critique"], ["3", "Round 3", "Vote"]]);
const STATUS = { running: ["run", "In session"], done: ["ok", "Done"], failed: ["bad", "Failed"], cancelled: ["off", "Cancelled"], interrupted: ["off", "Interrupted"] };
const SECTION_LABEL = { decision: "Decision", evidence: "Evidence", roadmap: "Roadmap", risks: "Risks" };
const AGREE = { agreed: ["ok", "Agreed"], majority: ["ok", "Majority"], split: ["warn", "Split"], conflict: ["bad", "Conflict"], empty: ["off", "Empty"] };

/** The code changed since the council read it: both hashes are known and differ. */
export const isRunOutdated = (run, currentHash) => Boolean(run?.targetHash && currentHash && run.targetHash !== currentHash);

/** Which of the three rounds are finished / running, from the rounds the server has reported so far. */
export function councilProgress(run) {
  const seen = new Set(arr(run?.result?.rounds || run?.rounds).map((r) => String(r?.round ?? "").charAt(0)));
  const running = run?.status === "running";
  const live = String(run?.currentRound ?? "").charAt(0);
  const next = COUNCIL_ROUNDS.find(([id]) => !seen.has(id))?.[0] || null;
  return COUNCIL_ROUNDS.map(([id, label, verb]) => ({
    id, label, verb, state: running && (live ? live === id : next === id) ? "active" : seen.has(id) || run?.status === "done" ? "done" : "todo",
  }));
}

/** The cost quote shown BEFORE any council launch. */
export function councilQuoteHtml({ estimate = null, loading = false, error = "", busy = false } = {}) {
  if (loading) return `<div class="hs-quote" data-council-quote><span class="muted">Working out the cost…</span></div>`;
  if (error) return `<div class="hs-quote err" data-council-quote><span>${esc(error)}</span><button type="button" class="btn sm" data-council-cancel>Close</button></div>`;
  if (!estimate) return "";
  const seats = arr(estimate.seats).map((s) => (typeof s === "string" ? s : s?.label || s?.id || "")).filter(Boolean);
  const calls = num(estimate.minHighCalls);
  const queen = estimate.excludedQueen && (typeof estimate.excludedQueen === "string" ? estimate.excludedQueen : estimate.excludedQueen.label || estimate.excludedQueen.id);
  if (!seats.length) return `<div class="hs-quote err" data-council-quote><span>No council seat is free right now: every seat is the active Queen, on SAVE or not installed.</span><button type="button" class="btn sm" data-council-cancel>Close</button></div>`;
  return `<div class="hs-quote" data-council-quote><div><b>${seats.length} ${seats.length === 1 ? "seat" : "seats"} × ${num(estimate.rounds) || 3} rounds = at least ${calls} High calls</b><small>${esc(seats.join(" · "))}${queen ? ` · ${esc(queen)} sits out (active Queen)` : ""}. Read-only: the council never edits files.</small></div>`
    + `<div class="hs-quote-acts"><button type="button" class="btn sm" data-council-cancel>Cancel</button><button type="button" class="btn sm primary" data-council-start${busy ? " disabled" : ""}>${busy ? "Starting…" : "Start council"}</button></div></div>`;
}

/** Raw headcount and weighted score next to each other, plus everyone who disagreed. */
export function councilTallyHtml(tally) {
  if (!tally) return "";
  const w = tally.weighted || {}; const holdouts = arr(tally.holdouts); const abst = arr(tally.abstained);
  const verdict = tally.tie ? "Tie: no decision" : tally.unanimous ? "Unanimous" : tally.approved ? "Approved" : "Not approved";
  return `<div class="hs-tally" data-council-tally><div class="hs-tally-v ${tally.tie ? "warn" : tally.approved ? "ok" : "bad"}"><small>Verdict</small><b>${esc(verdict)}</b>${tally.winner ? `<span>${esc(tally.winner)}</span>` : ""}</div>`
    + `<div><small>Headcount</small><b data-headcount>${esc(tally.headcount ?? "—")}</b><span>one seat, one vote</span></div>`
    + `<div><small>Weighted</small><b data-weighted>${w.total ? `${esc(num(w.for))} / ${esc(num(w.total))}` : "—"}</b><span>${w.total ? `${Math.round(num(w.pct))}% by seat weight` : "no votes yet"}</span></div></div>`
    + (holdouts.length ? `<div class="hs-dissent" data-council-dissent><h5>Dissent (${holdouts.length})</h5>${holdouts.map((h) => `<div><b>${esc(h.seatLabel || h.label || h.seat)}</b>${h.choice ? ` voted ${esc(h.choice)}` : ""}${h.reason ? `: ${esc(h.reason)}` : ""}</div>`).join("")}</div>` : "")
    + (abst.length ? `<div class="muted hs-abst">Abstained: ${esc(abst.map((a) => (typeof a === "string" ? a : a?.label || a?.seat || "")).filter(Boolean).join(", "))}</div>` : "");
}

export function councilRunHtml(run, { currentHash = null } = {}) {
  if (!run) return `<div class="hs-empty"><b>No council run selected</b><span>Pick a run on the left, or describe a question and get a cost quote.</span></div>`;
  const [cls, label] = STATUS[run.status] || ["off", run.status || "Unknown"];
  const res = run.result || {}; const label4 = new Map(arr(res.seats).map((s) => [s.id, s.label || s.id]));
  const seatName = (id) => label4.get(id) || id || "";
  const tally = res.tally ? { ...res.tally, holdouts: arr(res.tally.holdouts).map((h) => ({ ...h, seatLabel: seatName(h.seat) })), abstained: arr(res.tally.abstained).map((a) => (typeof a === "string" ? seatName(a) : a)) } : null;
  const sections = Object.entries(res.plan?.sections || {}).filter(([, s]) => s && (s.text || s.status));
  return `<article class="hs-crun" data-council-run="${esc(run.id)}"><header><h3>${esc(run.topic || "Council run")}</h3><span class="hs-chip ${cls}">${esc(label)}</span>${isRunOutdated(run, currentHash) ? `<span class="hs-chip warn" data-council-outdated data-tip="The code changed after the council read it. Run it again for a current verdict.">Outdated</span>` : ""}</header>`
    + `<ol class="hs-rounds" aria-label="Council progress">${councilProgress(run).map((r) => `<li class="${r.state}" data-round="${r.id}"><b>${r.label}</b><span>${r.verb}</span></li>`).join("")}</ol>`
    + (arr(res.seats).length ? `<div class="hs-seats">${res.seats.map((s) => `<span class="hs-chip">${esc(s.label || s.id)}${s.weight != null ? ` <small>weight ${esc(s.weight)}</small>` : ""}</span>`).join("")}</div>` : "")
    + (res.headline ? `<p class="hs-headline">${esc(res.headline)}</p>` : "")
    + councilTallyHtml(tally)
    + sections.map(([k, s]) => { const [c, l] = AGREE[s.status] || ["off", s.status || ""]; return `<section class="hs-csec"><h4>${esc(SECTION_LABEL[k] || k)}${l ? ` <span class="hs-chip ${c}">${esc(l)}</span>` : ""}</h4><div class="hs-ctext">${esc(s.text || "—")}</div>${arr(s.holdouts).length ? `<small class="muted">Held out: ${esc(s.holdouts.map((h) => seatName(typeof h === "string" ? h : h?.seat)).filter(Boolean).join(", "))}</small>` : ""}</section>`; }).join("")
    + (arr(res.failures).length ? `<div class="hs-dissent"><h5>Seats that could not finish a round</h5>${res.failures.map((f) => `<div><b>${esc(seatName(f.seat))}</b> · round ${esc(f.round)}${f.reason ? `: ${esc(f.reason)}` : ""}</div>`).join("")}</div>` : "")
    + (arr(res.rounds).length ? `<details class="hs-transcript"><summary>Round transcripts</summary>${res.rounds.map((r) => `<h5>Round ${esc(r.round)}</h5>${arr(r.outputs).map((o) => `<div class="hs-out"><b>${esc(seatName(o.seat))}</b><pre>${esc(o.text)}</pre></div>`).join("")}`).join("")}</details>` : "")
    + (run.error ? `<div class="hs-err">${esc(run.error)}</div>` : "") + `</article>`;
}

export function councilViewHtml({ runs = [], run = null, topic = "", quote = null, currentHash = null, hasProject = true, loading = false, error = "" } = {}) {
  if (!hasProject) return `<div class="hs-empty"><b>Open a project first</b><span>The council reviews one project at a time.</span></div>`;
  const list = arr(runs);
  return `<div class="hs-council"><aside class="hs-cside"><form data-council-form><label for="hsCouncilTopic">What should the council review?</label><textarea id="hsCouncilTopic" data-keep="council-topic" data-council-topic rows="3" maxlength="4000" placeholder="e.g. Is the save format safe to ship?">${esc(topic)}</textarea><button type="submit" class="btn sm" data-council-estimate>Get cost quote</button></form>${quote ? councilQuoteHtml(quote) : ""}`
    + `<div class="hs-clist" data-keep-scroll="council-list">${error ? `<div class="hs-err">${esc(error)} <button type="button" class="btn sm" data-council-reload>Retry</button></div>` : ""}${list.map((r) => { const [cls, label] = STATUS[r.status] || ["off", r.status || ""]; return `<button type="button" class="hs-crow${run?.id === r.id ? " on" : ""}" data-council-open="${esc(r.id)}" aria-pressed="${run?.id === r.id}"><span>${esc(r.topic || "Council run")}</span><small><i class="hs-dot ${cls}"></i>${esc(label)}${isRunOutdated(r, currentHash) ? " · Outdated" : ""}${r.headline ? ` · ${esc(r.headline)}` : ""}</small></button>`; }).join("") || (error ? "" : `<div class="muted hs-none">${loading ? "Loading runs…" : "No council runs yet."}</div>`)}</div></aside>`
    + `<main class="hs-cmain" data-keep-scroll="council-main">${councilRunHtml(run, { currentHash })}</main></div>`;
}

/**
 * State + clicks of the Council sub-view. deps: { api, toast, getProjectId(), getThreadId(), getCurrentHash(), rerender() }.
 * -> { html(), load(force), apply(event), onClick(e), onInput(e), onSubmit(e), openRun(id) }
 */
export function createCouncilPane({ api, toast, getProjectId, getThreadId = () => null, getCurrentHash = () => null, rerender }) {
  const fresh = (pid) => ({ pid, runs: [], full: new Map(), sel: null, topic: "", quote: null, loaded: false, loading: false, error: "" });
  let s = fresh(null);
  const sync = () => { const pid = getProjectId() || null; if (s.pid !== pid) s = fresh(pid); return s; };
  const selected = () => { const st = sync(); const row = st.runs.find((r) => r.id === st.sel) || null; return st.full.get(st.sel) || row; };

  async function load(force = false) {
    const st = sync(); if (!st.pid || st.loading || (st.loaded && !force)) return;
    st.loading = true; st.error = "";
    try { st.runs = arr((await api(`/api/v2/council/runs?projectId=${encodeURIComponent(st.pid)}`))?.runs); st.loaded = true; if (!st.sel && st.runs[0]) st.sel = st.runs[0].id; } catch (e) { st.error = `Council runs could not be loaded: ${e.message}`; st.loaded = true; }
    st.loading = false;
    if (s === st) { rerender(); if (st.sel) openRun(st.sel); }
  }
  async function openRun(id) {
    const st = sync(); st.sel = id; rerender();
    if (st.full.get(id)?.result) return;
    try { const r = (await api(`/api/v2/council/runs/${encodeURIComponent(id)}`))?.run; if (r) st.full.set(id, r); } catch (e) { toast(`Council run: ${e.message}`, { error: true }); }
    if (s === st) rerender();
  }
  async function estimate() {
    const st = sync(); if (!st.topic.trim()) { toast("Write what the council should review first", { ms: 2200 }); return; }
    st.quote = { loading: true }; rerender();
    try { st.quote = { estimate: await api("/api/v2/council/estimate", { projectId: st.pid }) }; } catch (e) { st.quote = { error: `No quote: ${e.message}` }; }
    if (s === st) rerender();
  }
  async function start() {
    const st = sync(); if (!st.quote?.estimate || st.quote.busy) return;
    st.quote = { ...st.quote, busy: true }; rerender();
    try {
      const r = await api("/api/v2/council/run", { projectId: st.pid, threadId: getThreadId() || undefined, topic: st.topic.trim(), source: "manual", ...(getCurrentHash() ? { targetHash: getCurrentHash() } : {}) });
      const id = r?.run?.id || r?.runId || null; st.quote = null; st.topic = "";
      if (r?.run) apply({ projectId: st.pid, run: r.run });
      if (id) st.sel = id;
      toast("Council is in session", { ms: 1800 }); load(true);
    } catch (e) { st.quote = { error: `The council did not start: ${e.message}` }; }
    if (s === st) rerender();
  }
  /** SSE council_update {projectId, run}. */
  function apply(d) {
    const st = sync(); if (!d?.run?.id || d.projectId !== st.pid) return false;
    const i = st.runs.findIndex((r) => r.id === d.run.id);
    if (i >= 0) st.runs[i] = { ...st.runs[i], ...d.run }; else st.runs.unshift(d.run);
    const old = st.full.get(d.run.id);
    if (d.run.result || old) st.full.set(d.run.id, { ...old, ...d.run, result: d.run.result || old?.result });
    if (!st.sel) st.sel = d.run.id;
    if (d.run.status !== "running" && !d.run.result && st.sel === d.run.id) { st.full.delete(d.run.id); openRun(d.run.id); }
    return true;
  }
  return {
    html: () => { const st = sync(); return councilViewHtml({ runs: st.runs, run: selected(), topic: st.topic, quote: st.quote, currentHash: getCurrentHash(), hasProject: Boolean(st.pid), loading: st.loading || !st.loaded, error: st.error }); },
    load, apply, openRun,
    onInput(e) { if (!e.target.matches?.("[data-council-topic]")) return false; sync().topic = e.target.value; return true; },
    onSubmit(e) { if (!e.target.matches?.("[data-council-form]")) return false; e.preventDefault(); estimate(); return true; },
    onClick(e) {
      const open = e.target.closest("[data-council-open]"); if (open) { openRun(open.dataset.councilOpen); return true; }
      if (e.target.closest("[data-council-cancel]")) { sync().quote = null; rerender(); return true; }
      if (e.target.closest("[data-council-start]")) { start(); return true; }
      if (e.target.closest("[data-council-reload]")) { load(true); return true; }
      return false;
    },
  };
}
