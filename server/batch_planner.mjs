// v2.0.0 Phase 3 — `/batch` fan-out planner (Pillar #11).
// Turns `/batch <template> :: a, b, c` into planWave-compatible items (one isolated-worktree bee per target) plus an
// integration verification step. It NEVER dispatches anything itself — the items flow through `planWave` like any
// other wave, so there is exactly one dispatcher. Council rule: N individually green worktrees must merge into an
// integration branch and pass combined verification before anything touches the base branch.

export const BATCH_MIN_ITEMS = 1;
export const BATCH_MAX_ITEMS = 20;

const BATCH_RE = /^\s*\/batch(?:\s+|$)([\s\S]*)$/i;
const SAFE_ID_RE = /[^A-Za-z0-9._-]+/g;

/** Parse `/batch <template> :: <item1>, <item2>` (or a newline list after `::`). Returns null for non-/batch text. */
export function parseBatchCommand(text) {
  if (typeof text !== "string") return null;
  const m = BATCH_RE.exec(text);
  if (!m) return null;
  const body = m[1];
  const sep = body.indexOf("::");
  if (sep < 0) return { template: body.trim(), targets: [] };
  const template = body.slice(0, sep).trim();
  const rest = body.slice(sep + 2);
  const parts = /\r?\n/.test(rest.trim()) ? rest.split(/\r?\n/) : rest.split(",");
  const targets = parts
    .map((s) => s.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter(Boolean);
  return { template, targets };
}

/** True when a target looks like a relative file path (no drive letter, no leading slash, no `..` segment). */
export function looksLikeRelativePath(target) {
  if (typeof target !== "string") return false;
  const t = target.trim();
  if (!t || /\s/.test(t)) return false;
  if (/^[A-Za-z]:/.test(t) || /^[\\/]/.test(t) || /^~/.test(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return false;
  const segs = t.split(/[\\/]+/);
  if (segs.some((s) => s === "..")) return false;
  return /[\\/]/.test(t) || /\.[A-Za-z0-9]{1,8}$/.test(t);
}

function sanitizeBatchId(raw) {
  const s = String(raw ?? "").replace(SAFE_ID_RE, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return s;
}

/** Replace every `{{target}}` with the literal target (function replacer, so `$&` / `$1` are never expanded). */
function fillTemplate(template, target) {
  return template.replace(/\{\{\s*target\s*\}\}/g, () => target);
}

function shortTitle(target, max = 80) {
  return target.length > max ? `${target.slice(0, max - 1)}…` : target;
}

/**
 * Build a planWave-compatible batch. Throws on invalid input (empty template, 0 or > 20 targets after dedupe).
 * @returns {{ batchId, integrationBranch, items, integrationStep, total }}
 */
export function buildBatchWave({
  batchId,
  template,
  targets,
  role = "code",
  type = "code",
  model = null,
  baseBranch = "main",
  now = Date.now,
} = {}) {
  const tpl = typeof template === "string" ? template.trim() : "";
  if (!tpl) throw new Error("batch template is empty");
  if (!Array.isArray(targets)) throw new Error("batch targets must be an array");

  const seen = new Set();
  const uniq = [];
  for (const raw of targets) {
    if (typeof raw !== "string") continue;
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    uniq.push(t);
  }
  if (uniq.length < BATCH_MIN_ITEMS) throw new Error(`batch needs at least ${BATCH_MIN_ITEMS} target`);
  if (uniq.length > BATCH_MAX_ITEMS) throw new Error(`batch is capped at ${BATCH_MAX_ITEMS} targets (got ${uniq.length})`);

  const clock = typeof now === "function" ? now : () => Number(now) || Date.now();
  const id = sanitizeBatchId(batchId) || `b${Number(clock()).toString(36)}`;
  const base = sanitizeBatchId(baseBranch) || "main";
  const integrationBranch = `hmd/batch-${id}`;

  const items = uniq.map((target, i) => {
    const isPath = looksLikeRelativePath(target);
    const claims = isPath ? [target] : [];
    const item = {
      opId: `${id}:${i}`,
      batchId: id,
      batchIndex: i,
      target,
      title: shortTitle(target),
      name: `batch ${i + 1}/${uniq.length}: ${shortTitle(target, 60)}`,
      task: fillTemplate(tpl, target),
      role,
      type,
      model,
      claims,
      isolatedWorktree: true,
      integrationBranch,
    };
    if (isPath) item.owns = claims.slice(); // planWave reads `owns` for overlap detection
    return item;
  });

  const integrationStep = Object.freeze({
    opId: `${id}:integrate`,
    batchId: id,
    title: `Integrate batch ${id}`,
    name: `integrate batch ${id}`,
    task: `Merge the ${items.length} batch worktree branch(es) into ${integrationBranch} (based on ${base}) and run the combined verification. Do not touch ${base} until combined verification passes.`,
    role: "build",
    type: "build",
    model,
    integrationBranch,
    baseBranch: base,
    requiresCombinedVerify: true,
    needs: Object.freeze(items.map((_, i) => i)),
    isolatedWorktree: false,
  });

  return { batchId: id, integrationBranch, items, integrationStep, total: items.length };
}

const STATUS_BUCKET = {
  pending: "pending", queued: "pending", planned: "pending", waiting: "pending",
  working: "working", running: "working", buzzing: "working", active: "working",
  done: "done", complete: "done", completed: "done", success: "done", ok: "done", merged: "done",
  failed: "failed", error: "failed", errored: "failed",
  cancelled: "cancelled", canceled: "cancelled", stopped: "cancelled",
};

/** Summarize batch progress from an `opId -> status` map (plain object or Map). */
export function summarizeBatchProgress(batch, workerStates) {
  const items = Array.isArray(batch?.items) ? batch.items : [];
  const get = (k) => (workerStates instanceof Map ? workerStates.get(k) : workerStates?.[k]);
  const out = { total: items.length, pending: 0, working: 0, done: 0, failed: 0, cancelled: 0, pct: 0, readyToIntegrate: false };
  for (const it of items) {
    const raw = get(it?.opId);
    const bucket = STATUS_BUCKET[typeof raw === "string" ? raw.trim().toLowerCase() : ""] || "pending";
    out[bucket] += 1;
  }
  out.pct = out.total ? Math.round((out.done / out.total) * 100) : 0;
  out.readyToIntegrate = out.total > 0 && out.done === out.total;
  return out;
}
