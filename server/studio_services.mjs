// v2.6.0 Hive Studio services: builds the one shared job registry, Studio, 🍯 Honey Climb, 🐝 Ever-Buzz (∞) and the
// Review Council for server/index.mjs, and stops all of them together. No HTTP in here (see server/v2_routes.mjs).
import { createCouncilEngine, selectCouncilSeats } from "./council.mjs";
import { createJobRegistry } from "./cycle_engine.mjs";
import { pickQueen } from "./router.mjs";
import { createScopedSnapshots } from "./scoped_snapshots.mjs";
import { createProofService } from "./proof_capture.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { createEverBuzzService, createHoneyClimbService, createStudio } from "./studio.mjs";

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const MAX_CONTEXT_CHARS = 200_000;

/**
 * deps: { store, dataDir, orchestrator: () => Orchestrator, runners, worktrees, emit(type, data), getRouterState,
 * getTelemetry: async () => { providers }, runCheck?, runClimb?, runBuzz?, browserShot?, localImage?, proofOptions? }
 */
export function createStudioServices({ store, dataDir, orchestrator, runners, worktrees, emit = () => {}, getRouterState, getTelemetry = async () => null, runCheck, runClimb, runBuzz, browserShot = null, localImage = null, proofOptions = {} }) {
  const orch = () => orchestrator();
  let lastState = null;
  const routerState = async () => { lastState = await getRouterState(); return lastState; };
  const providersNow = () => orch()?.lastProviders || lastState?.providers || {};

  /** The seat that really answers as Queen Bee right now (her configured one while nothing is known yet). */
  function queenSeat() {
    const slot = orch().queenSlot();
    const p = pickQueen({ ...(lastState || {}), providers: providersNow(), protocol: store.getProtocol() }, slot);
    if (p.ok) return { providerId: p.providerId, model: p.model || p.provider?.model || "" };
    return { providerId: slot.providerId === "claude" && /fable/i.test(slot.model || "") ? "fable" : slot.providerId, model: slot.model || "" };
  }

  let studio = null; let honeyClimb = null; let everBuzz = null;
  const registry = createJobRegistry({
    stopRun: (id) => runners.stopRun(id, { confirm: true }),
    onChange: (job) => { for (const s of [studio, honeyClimb, everBuzz]) { try { s?.onJobChange(job); } catch { /* one listener (or a closed database) never blocks a stop */ } } },
  });
  const snapshots = createScopedSnapshots({ dataDir });
  /** Telemetry of one quota pool for the autonomous modes. A local model has no quota. */
  const getUsage = async (pool) => {
    if (providersNow()[pool]?.tier === "local") return { unmetered: true };
    return (await getTelemetry())?.providers?.[pool] || null;
  };

  /** WRK-25: a proof picture and a picture from the local generator never render at the same time. Taken in one step, so nobody slips in between. */
  async function heavySlot({ signal = null, waitMs = 10 * 60_000, retryMs = 2000 } = {}) {
    const o = orch(); const id = `proof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`; const until = Date.now() + waitMs; let why = "something heavy is still running";
    const release = () => { if (o.heavyWorkers.delete(id)) o.wakeGuardWaiters(); };
    for (;;) {
      if (signal?.aborted) return { ok: false, reason: "stopped" };
      if (["end_now", "wind_down"].includes(store.getProtocol()) || o.updateHold) return { ok: false, reason: "nothing new starts right now" };
      if (o.heavyActive() === 0 && !(runners.listRuns?.() || []).some((r) => r.kind === "local")) {
        o.heavyWorkers.add(id); let g;
        try { g = o.checkGuards ? await o.checkGuards({ isLocal: false, isHeavy: true, isGpu: true, heavyActive: 0, provider: null, item: { task: "proof picture", taskType: "code" } }) : { ok: true }; } catch { g = { ok: false, reason: "the GPU and memory could not be checked" }; }
        if (g?.ok !== false && !signal?.aborted) return { ok: true, release };
        release(); why = g?.reason || why;
      }
      if (Date.now() >= until) return { ok: false, reason: why };
      await new Promise((r) => { const t = setTimeout(done, retryMs); function done() { clearTimeout(t); signal?.removeEventListener("abort", done); r(); } signal?.addEventListener("abort", done, { once: true }); });
    }
  }
  const proofs = createProofService({ store, gate: productionGateOf(store), dataDir, localImage, browserShot, acquireSlot: heavySlot, ...proofOptions });

  studio = createStudio({
    prover: () => proofs,
    store, orchestrator, registry, worktrees, snapshots, emit, getRouterState: routerState, queenProviderId: () => queenSeat().providerId, ...(runCheck ? { runCheck } : {}),
    climbSummary: (id) => honeyClimb?.summaryOf(id) || null, buzzSummary: (id) => everBuzz?.summaryOf(id) || null, proposeClimb: (o) => honeyClimb.propose(o),
  });
  honeyClimb = createHoneyClimbService({ store, orchestrator, registry, worktrees, studio, emit, getUsage, dataDir, ...(runClimb ? { runClimb } : {}) });
  everBuzz = createEverBuzzService({ store, orchestrator, registry, worktrees, snapshots, studio, honeyClimb, emit, getUsage, ...(runBuzz ? { runBuzz } : {}) });
  store.setStudioSummaryProvider(studio.summary);

  // ---------------------------------------------------------------------------------------------- Review Council
  const councils = new Map(); // projectId -> { ac, runId, cwd, round, done }
  function pushCouncil(projectId, runId) {
    const run = runId && engine.getRun(runId);
    if (run) emit("council_update", { projectId, run: councilView(run) });
  }
  const councilView = (run) => { const c = councils.get(run.projectId); return c?.runId === run.id && run.status === "running" ? { ...run, currentRound: c.round } : run; };
  const engine = createCouncilEngine({
    store, getQueenSeat: queenSeat, getSettings: () => store.state.settings, getProviders: () => providersNow(),
    runSeat: async ({ seat, round, prompt, effort, signal, runId, projectId, threadId }) => {
      const job = councils.get(projectId);
      const provider = providersNow()[seat.id];
      if (!provider) throw new Error(`${seat.label} is not available`);
      if (job && job.round !== round) { job.round = round; job.runId = runId; pushCouncil(projectId, runId); }
      const r = await orch().runJobSeat({ provider, effort, prompt, cwd: job?.cwd || store.getProject(projectId)?.path, readOnly: true, projectId, threadId, role: "council", signal, task: `Council round ${round}`, record: { name: `Council: ${seat.label}`, councilRunId: runId } });
      store.recordDetachedUsage({ projectId, threadId, workerId: r.workerId, provider: seat.id, model: provider.model, taskType: "council", durationMs: r.durationMs, usage: r.usage });
      if (!r.ok) throw new Error(r.error || "no answer");
      return r.text;
    },
  });
  const needProject = (id) => store.getProject(id) || (() => { throw httpError(404, "unknown project"); })();

  const council = {
    async estimate({ projectId, seats = null }) {
      needProject(projectId); await routerState();
      const { minHighCalls, rounds, note } = engine.estimateCost({ seats });
      const picked = council.pick(seats);
      return { seats: picked.seats, rounds, minHighCalls, note, excluded: picked.excluded, excludedQueen: picked.excluded.find((x) => x.reason === "active_queen")?.id || null };
    },
    pick: (requested) => selectCouncilSeats({ requested, settings: store.state.settings, queen: queenSeat(), providers: providersNow() }),
    /** Starts the read-only review and returns its first record; the rounds go on in the background. */
    async run({ projectId, threadId = null, topic, source = "manual", targetHash = null, contextText = "", seats = null }) {
      const project = needProject(projectId);
      if (typeof topic !== "string" || !topic.trim()) throw httpError(400, "topic is required");
      if (typeof contextText !== "string" || contextText.length > MAX_CONTEXT_CHARS) throw httpError(413, `contextText is limited to ${MAX_CONTEXT_CHARS} characters`);
      if (threadId && !store.getThread(threadId)) throw httpError(404, "unknown thread");
      const proto = store.getProtocol(); // a council that already sits finishes its rounds under WIND DOWN; a new one does not start
      if (["end_now", "wind_down"].includes(proto) || orch().updateHold) throw httpError(409, orch().updateHold ? "An update is waiting. Start the council after the restart." : `${proto === "end_now" ? "End Now" : "Wind Down"} is on. Switch to Normal first.`);
      if (councils.has(projectId)) throw httpError(409, "A council is already running for this project.");
      const c = { ac: new AbortController(), runId: null, cwd: project.path, round: "1", done: null };
      councils.set(projectId, c); // taken before the first await: two quick clicks never start two councils
      try {
        await routerState();
        const job = source === "studio_job" || targetHash ? studio.auditTarget(projectId, targetHash) : null;
        const evidence = contextText || (job ? await studio.jobEvidence(job.id) : null);
        const text = typeof evidence === "string" ? evidence : evidence?.text || "";
        if (evidence?.cwd) c.cwd = evidence.cwd;
        // bound to the commit the council really reads, whatever the client sent; without a branch the engine hashes the evidence
        if (job) targetHash = await studio.integrationHead(job.id);
        if (c.ac.signal.aborted) throw httpError(409, "Stopped.");
        const known = new Set(engine.listRuns(projectId).map((r) => r.id));
        c.done = engine.runCouncil({ projectId, threadId, topic: topic.slice(0, 4000), source, target: job?.id || null, targetHash, directiveIds: job?.directiveId ? [job.directiveId] : [], contextText: text, seats, signal: c.ac.signal });
        const id = engine.listRuns(projectId).find((r) => !known.has(r.id))?.id || null; // the engine stores its record before its first await
        if (!id) { const r = await c.done; throw httpError(409, r.error === "no_council_seats" ? "No council seat is free: every seat is the active Queen, on SAVE or not installed." : r.error || "the council did not start"); }
        c.runId = id;
        if (job) studio.linkCouncil(job.id, id);
        void c.done.catch(() => {}).finally(() => { councils.delete(projectId); pushCouncil(projectId, id); studio.changed(projectId); });
        pushCouncil(projectId, id);
        return councilView(engine.getRun(id));
      } catch (e) { councils.delete(projectId); throw e; }
    },
    runs: (projectId) => { needProject(projectId); return engine.listRuns(projectId).map(councilView); },
    get: (id) => { const r = engine.getRun(id); if (!r) throw httpError(404, "unknown council run"); return councilView(r); },
    whenDone: (projectId) => Promise.resolve(councils.get(projectId)?.done).catch(() => {}),
    activeCount: () => councils.size,
  };

  /**
   * Stop everything that runs by itself. The new status is written synchronously, before the returned promise is awaited,
   * so a caller that kills every process next can never race a relaunch. reason: end_now | update_hold | shutdown.
   */
  function stopAll(reason) {
    for (const c of councils.values()) c.ac.abort();
    studio.stopSeals();
    return registry.stopAll(reason).catch((e) => ({ ok: false, stopped: 0, results: [], error: String(e?.message || e) }));
  }

  return {
    registry, snapshots, studio, honeyClimb, everBuzz, proofs, council, councilEngine: engine, queenSeat, getUsage, stopAll,
    activeCount: () => registry.activeCount() + councils.size,
    /** Server start: whatever ran when the app closed waits for the user's Resume. Nothing starts by itself. */
    boot() {
      const counts = store.pauseActiveJobsOnBoot();
      try { store.studioStore?.reconcileOrphanedSnapshots?.(); } catch { /* a clean-up problem never stops the start */ } // copies missing after a backup restore: no Undo offer
      studio.boot(); honeyClimb.boot(); everBuzz.boot(); return counts;
    },
    /** Why a chat or a project cannot be removed right now, or null. */
    busyReason({ projectId = null, threadId = null }) {
      if (threadId && studio.liveJobOf(threadId)) return "Stop the Studio job of this chat first.";
      if (projectId && (studio.holdFor(projectId)?.live || councils.has(projectId) || [honeyClimb, everBuzz].some((s) => ["running", "waiting", "resting"].includes(s.summaryOf(projectId)?.status)))) return "Stop the running Studio work of this project first.";
      return null;
    },
    close() { studio.close(); },
  };
}
