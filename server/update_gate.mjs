// v2.1.4 pause-and-auto-resume for the top-bar Update button.
//
//   click Update, 0 runs working  -> hold + capture + install now (no waiting card; late-typed work is still saved)
//   click Update, 1+ runs working -> "waiting": the orchestrator's update hold stops every NEW step (turn, queue drain,
//                                    bee launch, Queen review) while working runs finish; the saved protocol is untouched
//   working count reaches 0       -> capture the auto-resume payload, persist it (SQLite / JSON), install + restart
//   "Restart now"                 -> capture (incl. the running bees' tasks), stop every run (abort on stop error),
//                                    persist, install + restart
//   while installing              -> late queued / held work merges into the persisted payload (never silently dropped)
//   Cancel / install failure      -> merge late-held work, hold off, persisted payload cleared, held work resumes now
//   next boot                     -> one-shot take of the payload (dropped on staged backup restore), current protocol
//                                    respected (never overwrites a newer END NOW), work re-dispatched once
//
// Everything is in-process and injectable: under `node --test` the installer is a fake.

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Merge live held/queued work into an already-captured payload without losing earlier stopped turns/bees. */
function mergeCapturedPayloads(base, live, { orchestrator, protocol, reason, version, now }) {
  const byThread = new Map();
  const cloneThread = (t) => ({
    threadId: t.threadId,
    turns: (t.turns || []).map((x) => ({ ...x, options: { ...(x.options || {}) } })),
    bees: (t.bees || []).map((b) => ({ ...b })),
    queued: (t.queued || []).map((q) => ({ ...q, meta: { ...(q.meta || {}) }, options: { ...(q.options || {}) } })),
    held: t.held === true,
  });
  for (const t of base?.threads || []) byThread.set(t.threadId, cloneThread(t));
  const liveIds = new Set();
  for (const t of live?.threads || []) {
    liveIds.add(t.threadId);
    const cur = byThread.get(t.threadId);
    if (!cur) { byThread.set(t.threadId, cloneThread(t)); continue; }
    for (const turn of t.turns || []) {
      const dup = cur.turns.some((x) => x.text === turn.text && (x.stage || null) === (turn.stage || null));
      if (!dup) cur.turns.push({ ...turn, options: { ...(turn.options || {}) } });
    }
    for (const bee of t.bees || []) {
      const dup = cur.bees.some((b) => b.task === bee.task && b.state === bee.state);
      if (!dup) cur.bees.push({ ...bee });
    }
    cur.queued = (t.queued || []).map((q) => ({ ...q, meta: { ...(q.meta || {}) }, options: { ...(q.options || {}) } }));
    cur.held = t.held === true;
  }
  for (const [tid, cur] of byThread) {
    if (!liveIds.has(tid) && typeof orchestrator.listQueue === "function" && orchestrator.listQueue(tid).length === 0) {
      cur.queued = [];
      cur.held = false;
    }
  }
  const threads = [...byThread.values()].filter((t) => t.turns.length || t.bees.length || t.queued.length);
  return {
    v: 1,
    at: base?.at || now(),
    reason: reason || base?.reason || "graceful",
    protocol: protocol || base?.protocol || null,
    version: version || base?.version || null,
    threads,
  };
}

/**
 * createUpdateGate({ orchestrator, store, installer, emit }) -> { request, restartNow, cancel, check, syncCaptured, onProgress, resumeOnBoot, dispose, view }
 *   installer: createUpdateInstaller() (install / preflight / cancel / progress / busy)
 *   emit(view): "update_pending" SSE push on every phase change
 */
export function createUpdateGate({ orchestrator, store, installer, emit = () => {}, now = Date.now, defer = (fn) => setImmediate(fn) }) {
  let phase = "idle"; // idle | waiting | installing
  let since = 0; let version = null; let reason = null;
  /** The payload captured when this session's update was triggered (in-process recovery if the install fails). */
  let captured = null; let halted = false;
  let checkQueued = false;
  let disposed = false;

  const view = () => ({ pending: phase !== "idle", phase, since: since || null, version, reason, active: orchestrator.workingCount() });
  const push = () => { if (disposed) return; try { emit(view()); } catch { /* listener error */ } };

  /** Re-sync late queued / held work into the persisted resume payload while installing. */
  function syncCaptured() {
    if (disposed || phase !== "installing") return null;
    const live = orchestrator.captureUpdateResume({ reason: reason || "graceful", includeLive: false, version });
    const merged = mergeCapturedPayloads(captured, live, {
      orchestrator, protocol: store.getProtocol(), reason, version, now,
    });
    captured = merged;
    try { store.setUpdateResume(merged.threads.length ? merged : null); } catch { /* best effort on incremental sync */ }
    return merged;
  }
  orchestrator.onUpdateSync = syncCaptured;

  /** Capture + persist + halt + install. The installer's own progress events (and onProgress below) take it from there. */
  async function trigger(why) {
    if (disposed || phase === "installing") return view();
    phase = "installing"; reason = why;
    // capture -> save -> halt: nothing is stopped unless the work to resume is safely on disk first
    const payload = orchestrator.captureUpdateResume({ reason: why, includeLive: true, version });
    captured = payload;
    try {
      store.setUpdateResume(payload.threads.length ? payload : null);
    } catch (e) {
      recover(`the work to resume could not be saved (${String(e?.message || e)})`);
      throw httpError(500, "the update was not started: the work to resume could not be saved");
    }
    const haltRes = await orchestrator.haltForUpdate({ stopRunning: why === "restart_now" });
    halted = true;
    if (haltRes?.errors?.length) {
      const msg = `could not stop all running bees (${haltRes.errors[0]})`;
      recover(msg);
      throw httpError(409, `the update was not started: ${msg}`);
    }
    try {
      installer.install();
    } catch (e) {
      recover(String(e?.message || e));
      throw e;
    }
    push();
    return view();
  }

  /**
   * Back to normal in this session: the hold ends, the saved payload is cleared (never replayed later) and everything
   * that was held or interrupted (including work that arrived while installing) resumes now.
   */
  function recover(why = null) {
    if (disposed) return;
    const liveHeld = orchestrator.captureUpdateResume({ reason: "graceful", includeLive: false, version });
    const payload = halted && captured
      ? mergeCapturedPayloads(captured, liveHeld, { orchestrator, protocol: store.getProtocol(), reason: "graceful", version, now })
      : liveHeld;
    phase = "idle"; since = 0; reason = null; captured = null; halted = false;
    try { store.takeUpdateResume(); } catch { /* nothing saved */ }
    orchestrator.setUpdateHold(false);
    const note = why ? `The update did not finish (${String(why).slice(0, 160)}) — resuming the paused work.` : "Update cancelled — resuming the paused work.";
    try { orchestrator.resumeAfterUpdate(payload, { inProcess: true, note }); } catch { /* best effort */ }
    push();
  }

  return {
    view,
    syncCaptured,
    /** Stop reacting to installer / worker events during server shutdown so close() never fires recover(). */
    dispose() { disposed = true; if (orchestrator.onUpdateSync === syncCaptured) orchestrator.onUpdateSync = null; },
    /** The user clicked Update. Returns the installer progress (started now) or { stage: "pending", pending }. */
    request() {
      if (phase === "waiting") return { stage: "pending", version, pending: view() };
      if (phase === "installing") return { ...installer.progress(), pending: view() };
      if (installer.busy?.()) return installer.install();
      const st = installer.preflight(); // 409 when there is nothing safe to install: never pause for nothing
      const active = orchestrator.workingCount();
      if (!active) {
        // 0 working bees: start installing immediately (no waiting card), but still hold & persist any queued or
        // late-submitted work so nothing typed during the download is lost on restart.
        phase = "installing"; since = now(); version = st?.latest || null; reason = "graceful"; halted = true;
        orchestrator.setUpdateHold(true);
        const payload = orchestrator.captureUpdateResume({ reason: "graceful", includeLive: true, version });
        captured = payload;
        if (payload.threads.length) {
          try { store.setUpdateResume(payload); } catch (e) {
            recover(`the work to resume could not be saved (${String(e?.message || e)})`);
            throw httpError(500, "the update was not started: the work to resume could not be saved");
          }
        }
        try {
          return installer.install();
        } catch (e) {
          recover(String(e?.message || e));
          throw e;
        }
      }
      phase = "waiting"; since = now(); version = st?.latest || null; reason = null;
      orchestrator.setUpdateHold(true);
      push();
      return { stage: "pending", version, pending: view() };
    },
    /** "Restart now": stop every run, persist their tasks + the queues, install right away. */
    async restartNow() {
      if (phase === "installing") return view();
      if (phase !== "waiting") throw httpError(409, "no update is waiting");
      return trigger("restart_now");
    },
    /** Cancel while waiting (or while the download is still cancellable). */
    cancel() {
      if (phase === "waiting") { recover(null); return view(); }
      if (phase === "installing") { installer.cancel(); return view(); } // onProgress("cancelled") then recovers
      throw httpError(409, "no update is waiting");
    },
    /** Working runs changed: the moment none is left, the waiting update goes ahead (deferred out of the store event). */
    check() {
      if (disposed || phase !== "waiting" || checkQueued) return;
      checkQueued = true;
      defer(() => {
        checkQueued = false;
        if (disposed || phase !== "waiting") return;
        if (orchestrator.workingCount() === 0) trigger("graceful").catch(() => {});
        else push(); // the card shows the live "N still working" count
      });
    },
    /** Every installer progress event: sync late work before exit; failed/cancelled install releases hold & resumes. */
    onProgress(p) {
      if (disposed || phase !== "installing") return;
      if (p?.stage === "installing" || p?.restart === true) syncCaptured();
      else if (p?.stage === "error") recover(p.error || "unknown error");
      else if (p?.stage === "cancelled") recover("cancelled");
    },
    /**
     * Boot: take the one-shot payload (cleared on disk BEFORE anything is dispatched) and re-dispatch the interrupted /
     * queued work under the current persisted protocol (never overwriting a newer END NOW / WIND DOWN). A staged backup
     * restore discards any restored updateResume payload so old completed work is never replayed.
     * Returns { resumed, protocol } | null.
     */
    resumeOnBoot({ stagedRestore = null } = {}) {
      const { payload } = store.takeUpdateResume({ now: now() });
      if (!payload || stagedRestore?.applied) return null;
      const protocol = store.getProtocol();
      const r = orchestrator.resumeAfterUpdate(payload, { inProcess: false });
      return { resumed: r.resumed, protocol };
    },
  };
}
