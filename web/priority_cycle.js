// Back-and-forth ("ping-pong") model priority stepping:
//   BURN -> NORMAL -> SAVE -> NORMAL -> BURN -> ...
// SAVE never jumps directly to BURN and BURN never jumps directly to SAVE.
// Direction of travel is tracked per model id in memory (1 = toward save, -1 = toward burn),
// surviving card re-renders and live provider refreshes; a full reload/restart resets to the
// default direction (1: NORMAL -> SAVE first).

export const PRIO_ORDER = Object.freeze(["burn", "normal", "save"]);

function normPrio(prio) {
  const p = String(prio || "").toLowerCase();
  return PRIO_ORDER.includes(p) ? p : "normal";
}

/**
 * Pure single-step calculation.
 * @param {string} current - "burn" | "normal" | "save"
 * @param {number} [dir=1] - direction of travel: 1 (toward save) or -1 (toward burn)
 * @returns {{ prio: "burn" | "normal" | "save", dir: 1 | -1 }}
 */
export function nextPriorityStep(current, dir = 1) {
  const cur = normPrio(current);
  const d = dir === -1 ? -1 : 1;
  if (cur === "burn") return { prio: "normal", dir: 1 };
  if (cur === "save") return { prio: "normal", dir: -1 };
  return d === -1 ? { prio: "burn", dir: -1 } : { prio: "save", dir: 1 };
}

/**
 * Per-model stateful stepper that remembers direction of travel across re-renders and live
 * provider refreshes, and adapts when priority is changed externally.
 */
export function createPriorityCycle() {
  const dirs = new Map(); // providerId -> 1 | -1
  const lastSeen = new Map(); // providerId -> "burn" | "normal" | "save"

  function dirOf(id) {
    return dirs.get(id) === -1 ? -1 : 1;
  }

  /** Compute the next priority and direction without mutating state yet (commit after save succeeds). */
  function peek(id, current) {
    return nextPriorityStep(current, dirOf(id));
  }

  /** Commit the resulting priority + direction after a click succeeds. */
  function commit(id, prio, dir) {
    const p = normPrio(prio);
    const d = dir === -1 ? -1 : 1;
    dirs.set(id, d);
    lastSeen.set(id, p);
    return p;
  }

  /** Compute and commit one step in a single call. */
  function step(id, current) {
    const next = peek(id, current);
    commit(id, next.prio, next.dir);
    return next.prio;
  }

  /**
   * Sync with a live providers snapshot (e.g. after SSE / refresh).
   * Unchanged priorities leave stored directions untouched; external transitions update direction
   * naturally (burn -> normal continues toward save; save -> normal continues toward burn).
   */
  function observe(providers) {
    if (!Array.isArray(providers)) return;
    for (const p of providers) {
      if (!p?.id) continue;
      const cur = normPrio(p.prio);
      const prev = lastSeen.get(p.id);
      if (prev && prev !== cur) {
        if (cur === "burn") dirs.set(p.id, 1);
        else if (cur === "save") dirs.set(p.id, -1);
        else if (prev === "burn") dirs.set(p.id, 1);
        else if (prev === "save") dirs.set(p.id, -1);
      }
      lastSeen.set(p.id, cur);
    }
  }

  return { peek, commit, step, observe, dirOf };
}
