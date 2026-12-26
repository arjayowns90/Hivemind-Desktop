// The one GPU lease of the Media Studio (v2.11.0, docs/DESIGN_RULES.md MED-02).
//
// free -> reserved -> (hardware check) -> (look again) -> held -> free
//
// The lease puts its own "media_..." id into orchestrator.heavyWorkers in the same step in which it looked, so heavy bees,
// proof pictures (server/studio_services.mjs heavySlot) and the local picture generator all see it at once. The look after
// the hardware check catches anything that was already past its own check when the id appeared: then the lease steps back.
// None of this depends on the "one heavy task" switch.
import crypto from "node:crypto";

export const LEASE_PREFIX = "media_";
const isMedia = (id) => String(id).startsWith(LEASE_PREFIX);
const isProof = (id) => String(id).startsWith("proof_");

/**
 * deps: { orchestrator: () => ({ heavyWorkers, heavyActive(), wakeGuardWaiters(), updateHold }), listRuns: () => runs,
 *         checkHardware: async (opts) => { ok, reason }, getProtocol: () => string, onChange? }
 */
export function createGpuLease({ orchestrator, listRuns = () => [], checkHardware = async () => ({ ok: true }), getProtocol = () => "normal", onChange = () => {} } = {}) {
  let current = null; // { id, state: "reserved" | "held", label, since }
  const localRuns = () => listRuns().filter((r) => r?.kind === "local").length;
  const othersActive = (id) => { const o = orchestrator(); return o.heavyActive() - (o.heavyWorkers.has(id) ? 1 : 0) + localRuns(); };
  const barred = () => (["end_now", "wind_down"].includes(getProtocol()) || orchestrator().updateHold ? "nothing new starts right now" : null);
  const refuse = (reason, code = "gpu_busy") => ({ ok: false, code, reason });

  function release(id) {
    if (!current || current.id !== id) return false;
    current = null;
    const o = orchestrator();
    o.heavyWorkers.delete(id); o.wakeGuardWaiters?.(); onChange();
    return true;
  }
  /** Take the GPU, or say why not. Never waits in a queue: the user sees the reason and decides. */
  async function acquire({ label = "Media Studio", signal = null } = {}) {
    const no = barred(); if (no) return refuse(no, "held_back");
    if (signal?.aborted) return refuse("stopped", "stopped");
    const o = orchestrator();
    if (current) return refuse(`${current.label} is using the GPU`);
    if (o.heavyActive() !== 0 || localRuns() !== 0) return refuse("something heavy is already running on this PC");
    const id = `${LEASE_PREFIX}${Date.now().toString(36)}_${crypto.randomBytes(6).toString("hex")}`;
    current = { id, state: "reserved", label, since: Date.now() };
    o.heavyWorkers.add(id); onChange(); // looked and reserved in one step: nothing can slip in between
    let g;
    try { g = await checkHardware({ isLocal: false, isHeavy: true, isGpu: true, heavyActive: 0 }); } catch { g = { ok: false, reason: "the GPU and memory could not be checked" }; }
    await new Promise((r) => setImmediate(r)); // whoever passed its own check before the reservation has registered by now
    const why = signal?.aborted ? ["stopped", "stopped"] : barred() ? [barred(), "held_back"] : g?.ok !== true ? [g?.reason || "the GPU and memory could not be checked", "hardware_busy"]
      : current?.id !== id ? ["stopped", "stopped"] : othersActive(id) > 0 ? ["something heavy started at the same moment", "gpu_busy"] : null;
    if (why) { release(id); return refuse(...why); }
    current = { ...current, state: "held" }; onChange();
    return { ok: true, id, release: () => release(id) };
  }
  const ids = (test) => [...orchestrator().heavyWorkers].some(test);
  return {
    acquire, release,
    status: () => (current ? { ...current } : null),
    /** For the local picture generator: a media lease (reserved or held) or a proof picture owns the GPU. */
    blocksPictures: () => ids((id) => isMedia(id) || isProof(id)),
    /** For GPU bees and local models. Proof ids do not count: heavySlot asks the same guard while it holds its own. */
    blocksGpuWork: () => ids(isMedia),
  };
}

const HELD = Object.freeze({ ok: false, guard: "mediaLease", reason: "anti-lockup: the Media Studio is using this PC's GPU" });
/** checkHardware of the local picture generator, with the lease in front of it. */
export const pictureCheck = (lease, check) => async (o) => (lease.blocksPictures() ? { ...HELD } : check(o));
/** The part of checkGuards that belongs to the lease: null = nothing to say. */
export const leaseGuard = (lease, { isLocal = false, isGpu = false } = {}) => ((isLocal || isGpu) && lease.blocksGpuWork() ? { ...HELD } : null);
