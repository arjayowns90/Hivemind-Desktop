// v1.3.20 Phase 1: Deterministic wave planning, path-overlap grouping, contract injection,
// self-reported BLOCKED detection, control-marker neutralization, and post-batch diff audit.
// Zero model calls, zero network, zero disk side effects.
import { formatFixGuardGateLines } from "./design_rules.mjs"; // v2.1.7 fix-bee regression-guard gate lines
import { effectiveAuditChanges } from "./studio_ownership.mjs"; // v2.6.0 Studio: effective department owner of a file

export const CONTRACT_MAX_CHARS = 1500;
export const REVIEW_FLAGS_MAX_CHARS = 1500;
export const BLOCKED_QUESTION_MAX_CHARS = 400;

const EFFORT_RANK = Object.freeze({ low: 1, medium: 2, high: 3, xhigh: 4 });
const QUEEN_MARKER_LINE_RE = /^(\s*(?:#+\s*)?\**)(REPLY_TO_USER|DISPATCH_PLAN|PLANNED_OPS|REVIEW_SCORES|PERMISSION_REQUESTS|USER_QUESTIONS|QUICK_LAUNCH|WORKER_ACTIONS|APP_LOOKUP|APP_ACTIONS|DEPT_DISPATCH|DEPT_REPORT|DEPT_PROPOSE_CLIMB|SHARED_FILE_REQUEST)\b/gm;
const BLOCKED_LINE_RE = /^BLOCKED:\s*(.+)$/i;

/**
 * Normalize a relative file or folder path for overlap comparison.
 * Rejects empty strings, absolute paths, Windows drive letters, and `..` traversal.
 * v2.6.0: claims are bare folder prefixes. One trailing `/**` is stripped; every other wildcard (`src/*.js`, `**`,
 * `a/?/b`) is rejected, because a literal prefix check would never match it. `{ file: true }` = a real changed file
 * from git, where `*` / `?` are ordinary characters and must never make the file invisible to the audit.
 */
export function normalizeOwnedPath(raw, { caseInsensitive = true, file = false } = {}) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().replace(/\\/g, "/");
  if (!file) {
    s = s.replace(/\/\*\*\/*$/, "/");
    if (/[*?]/.test(s)) return null;
  }
  if (!s) return null;
  if (/^[a-zA-Z]:/.test(s) || s.startsWith("/")) return null;
  s = s.replace(/\/+/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  s = s.replace(/\/+$/, "");
  if (!s || s === ".") return null;
  const parts = s.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return caseInsensitive ? s.toLowerCase() : s;
}

/** Whole-path or whole-folder containment check: `src/auth` matches `src/auth/login.js`, NOT `src/auth-helper.js`. */
export function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Sanitize an item's optional `owns` array (normalized, deduplicated, bounded). */
export function cleanOwns(raw, opts = {}) {
  const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? [raw] : []);
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    if (out.length >= 64) break;
    const norm = normalizeOwnedPath(entry, opts);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/** Sanitize an item's optional `needs` list of 0-based plan indices. */
export function cleanNeeds(raw, total, selfIdx) {
  const list = Array.isArray(raw) ? raw : (Number.isInteger(raw) ? [raw] : []);
  const seen = new Set();
  for (const v of list) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 0 && n < total && n !== selfIdx) seen.add(n);
  }
  return [...seen].sort((a, b) => a - b);
}

/** Sanitize an optional Queen-written contract (never silently truncated — oversized contracts trigger merge). */
export function cleanContract(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/\r\n?/g, "\n").trim();
}

function strictestEffort(a, b) {
  const ra = EFFORT_RANK[a] || 0;
  const rb = EFFORT_RANK[b] || 0;
  if (!ra && !rb) return null;
  return ra >= rb ? a : b;
}

/** v1.3.35: task types / labels that mean "ship it" (build, package, release, publish) rather than "change code". */
export const SHIP_TASK_TYPES = Object.freeze(["build", "release", "ship", "publish", "deploy"]);
const SHIP_LABEL_RE = /\b(?:ship|shipping|release|publish|deploy|build (?:the )?installer|installer build|package (?:the )?app)\b/i;

/**
 * v1.3.35: true for a build / ship / release / publish job. Checked on the task type (taskType or type) and on the
 * short name / role only (never the free-form task text, so "fix the release notes parser" stays a fix job).
 */
export function isShipOrBuild(item) {
  if (!item || typeof item !== "object") return false;
  for (const k of ["taskType", "type"]) {
    const v = typeof item[k] === "string" ? item[k].trim().toLowerCase() : "";
    if (v && SHIP_TASK_TYPES.includes(v)) return true;
  }
  for (const k of ["name", "role"]) {
    if (typeof item[k] === "string" && SHIP_LABEL_RE.test(item[k])) return true;
  }
  return false;
}

class UnionFind {
  constructor(n) {
    this.p = Array.from({ length: n }, (_, i) => i);
  }
  find(x) {
    while (this.p[x] !== x) {
      this.p[x] = this.p[this.p[x]];
      x = this.p[x];
    }
    return x;
  }
  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return false;
    if (ra < rb) this.p[rb] = ra;
    else this.p[ra] = rb;
    return true;
  }
}

/**
 * Group overlapping or dependent writable items into single combined jobs (in parallel/full_tilt mode)
 * and map single-writer `needs` for read-only reviewers so they wait before taking a worker slot.
 * Plans with zero `owns`/`needs`/`contract` fields are returned completely untouched.
 */
export function planWave(items, { parallel = false, worktrees = true, caseInsensitive = true } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { planned: [], indexMap: [], serializeUnclaimed: false, warnings: [] };

  const hasAnyMeta = list.some((it) =>
    (Array.isArray(it?.owns) && it.owns.length > 0)
    || (typeof it?.owns === "string" && it.owns.trim().length > 0)
    || (Array.isArray(it?.needs) && it.needs.length > 0)
    || Number.isInteger(it?.needs)
    || (typeof it?.contract === "string" && it.contract.trim().length > 0)
  );
  if (!hasAnyMeta) {
    return {
      planned: list,
      indexMap: list.map((_, i) => i),
      serializeUnclaimed: false,
      warnings: [],
    };
  }

  const norm = list.map((it, i) => ({
    item: it,
    readOnly: it?.readOnly === true,
    owns: cleanOwns(it?.owns, { caseInsensitive }),
    needs: cleanNeeds(it?.needs, list.length, i),
    contract: cleanContract(it?.contract),
  }));

  const uf = new UnionFind(list.length);
  const reasons = new Map(); // root pair key -> short reason
  const link = (i, j, reason) => {
    uf.union(i, j);
    const key = `${Math.min(i, j)}:${Math.max(i, j)}`;
    if (!reasons.has(key)) reasons.set(key, reason);
  };
  // v1.3.35: a build / ship / release job is NEVER fused into a fix / code job (one Stop would kill both and the merged
  // bee kept only the first job's name). The pair stays as two separate bees and the dependent one waits instead.
  const ship = norm.map((n) => isShipOrBuild(n.item));
  const seqEdges = []; // [waiter, target] original indices: waiter starts only after target settles cleanly
  const sequence = (i, j) => {
    let waiter;
    if (norm[i].needs.includes(j) && !norm[j].needs.includes(i)) waiter = i;
    else if (norm[j].needs.includes(i) && !norm[i].needs.includes(j)) waiter = j;
    else waiter = ship[i] && !ship[j] ? i : j; // overlap only (or a two-way needs): the ship / build job (else the later one) goes second
    seqEdges.push([waiter, waiter === i ? j : i]);
  };
  // v2.6.0 Studio: jobs of different departments are sequenced on overlap / needs and NEVER fused, in every protocol
  // (a fused bee would carry one department's lead, memory and file limits into another's work). Items without a
  // department (deptId null, the Queen's own jobs) count as one more department, so a chain can't fuse through them.
  const deptOf = norm.map((n) => (typeof n.item?.deptId === "string" && n.item.deptId ? n.item.deptId : null));

  if (parallel) {
    for (let i = 0; i < norm.length; i++) {
      if (norm[i].readOnly) continue;
      for (let j = i + 1; j < norm.length; j++) {
        if (norm[j].readOnly) continue;
        const keepApart = ship[i] !== ship[j] || deptOf[i] !== deptOf[j];
        // 1. Overlapping `owns`
        let hitPath = null;
        for (const a of norm[i].owns) {
          for (const b of norm[j].owns) {
            if (pathsOverlap(a, b)) { hitPath = a.length >= b.length ? a : b; break; }
          }
          if (hitPath) break;
        }
        if (hitPath) { if (keepApart) sequence(i, j); else link(i, j, `both edit ${hitPath}`); continue; }
        // 2. Direct `needs` between writers (cycles naturally collapse into one component)
        if (norm[i].needs.includes(j) || norm[j].needs.includes(i)) {
          if (keepApart) sequence(i, j); else link(i, j, "dependency link");
          continue;
        }
        // 3. Oversized contract shared between writers — never truncate, merge instead
        if (!keepApart && norm[i].contract.length > CONTRACT_MAX_CHARS && norm[i].contract === norm[j].contract) {
          link(i, j, `contract exceeded ${CONTRACT_MAX_CHARS} chars`);
        }
      }
    }
  }

  // Group writable indices by component root; read-only items stay individual.
  const groups = new Map();
  for (let i = 0; i < norm.length; i++) {
    const key = norm[i].readOnly ? `ro:${i}` : `w:${uf.find(i)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }

  const orderedGroups = [...groups.values()].sort((a, b) => a[0] - b[0]);
  const indexMap = new Array(list.length);
  const warnings = [];
  let serializeUnclaimed = false;

  const planned = orderedGroups.map((members, newIdx) => {
    for (const m of members) indexMap[m] = newIdx;
    if (members.length === 1) {
      const idx = members[0];
      const n = norm[idx];
      const copy = { ...n.item };
      if (n.owns.length) copy.owns = n.owns;
      else if (!n.readOnly) {
        copy.unclaimedOwns = true;
        if (!worktrees) serializeUnclaimed = true;
      }
      if (n.contract) copy.contract = n.contract;
      return copy;
    }

    // Merge multiple linked writable items into one single job in original plan order.
    const first = norm[members[0]].item;
    const allOwns = [...new Set(members.flatMap((m) => norm[m].owns))];
    const contracts = [...new Set(members.map((m) => norm[m].contract).filter(Boolean))];
    let effort = first.effort || null;
    let heavy = first.heavy === true;
    let gpu = first.gpu === true;
    for (const m of members.slice(1)) {
      effort = strictestEffort(effort, norm[m].item.effort || null);
      if (norm[m].item.heavy === true) heavy = true;
      if (norm[m].item.gpu === true) gpu = true;
    }

    const memberSet = new Set(members);
    const groupReasons = new Set();
    for (const [k, r] of reasons.entries()) {
      const [a, b] = k.split(":").map(Number);
      if (memberSet.has(a) && memberSet.has(b)) groupReasons.add(r);
    }
    const reasonText = [...groupReasons].slice(0, 2).join("; ") || "overlapping scope";
    const combinedReason = `${members.length} tasks combined: ${reasonText}`;
    warnings.push(combinedReason);

    const combinedTask = members.map((m, k) => {
      const label = norm[m].item.name ? ` (${norm[m].item.name})` : "";
      return `### Part ${k + 1}${label}\n${String(norm[m].item.task || "").trim()}`;
    }).join("\n\n");

    const baseName = first.name ? `${String(first.name).slice(0, 18)} (+${members.length - 1})` : null;
    return {
      ...first,
      ...(baseName ? { name: baseName } : {}),
      task: combinedTask,
      ...(effort ? { effort } : {}),
      heavy,
      ...(gpu ? { gpu: true } : {}),
      ...(allOwns.length ? { owns: allOwns } : { unclaimedOwns: true }),
      ...(contracts.length ? { contract: contracts.join("\n\n") } : {}),
      combinedCount: members.length,
      combinedReason,
    };
  });

  // v1.3.35: map ship <-> fix sequencing edges onto planned indices (writer waits; any edge that would close a cycle is
  // dropped with a warning instead of deadlocking the wave).
  const waitsOn = planned.map(() => new Set());
  const reaches = (from, to) => {
    const seen = new Set(); const stack = [from];
    while (stack.length) {
      const x = stack.pop();
      if (x === to) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      for (const y of waitsOn[x]) stack.push(y);
    }
    return false;
  };
  for (const [w, t] of seqEdges) {
    const pw = indexMap[w]; const pt = indexMap[t];
    if (pw === pt || waitsOn[pw].has(pt)) continue;
    if (reaches(pt, pw)) {
      warnings.push(`${planned[pw].name || "Bee"} and ${planned[pt].name || "bee"} depend on each other; kept separate, not sequenced`);
      continue;
    }
    waitsOn[pw].add(pt);
  }
  for (let p = 0; p < planned.length; p++) {
    if (!waitsOn[p].size) continue;
    const targets = [...waitsOn[p]].sort((a, b) => a - b);
    planned[p] = { ...planned[p], waitForWriter: true, waitForIndices: targets, waitForIndex: targets[0] };
    warnings.push(`${planned[p].name || "Ship bee"} kept as its own bee and waits for ${targets.map((t) => planned[t].name || `job ${t + 1}`).join(", ")}`);
  }

  // Resolve read-only reviewer dependencies onto the remapped planned indices.
  for (let i = 0; i < norm.length; i++) {
    if (!norm[i].readOnly || !norm[i].needs.length) continue;
    const pIdx = indexMap[i];
    const depWriters = [...new Set(norm[i].needs.map((d) => indexMap[d]).filter((d) => d !== pIdx && planned[d]?.readOnly !== true))];
    if (depWriters.length === 1) {
      planned[pIdx].waitForIndex = depWriters[0];
    } else if (depWriters.length > 1) {
      planned[pIdx].waitForIndex = null;
      warnings.push(`${planned[pIdx].name || "Review bee"} depends on ${depWriters.length} separate writers; covered by batch review`);
    }
  }

  return { planned, indexMap, serializeUnclaimed, warnings };
}

/** Build the trailing contract suffix appended to the very end of a worker's prompt (preserves prompt caching). */
export function formatContractSuffix(contract) {
  const c = cleanContract(contract);
  if (!c) return "";
  return [
    "\n## Shared contract (written by Queen Bee — frozen for this wave)",
    c,
    "Do not change this contract on your own. If it cannot work or a required interface detail is missing, stop and end your final line with: BLOCKED: <your short question>",
  ].join("\n");
}

/** Detect self-reported `BLOCKED: <question>` on the last non-empty line of scrubbed final worker text. */
export function extractBlockedQuestion(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const last = lines[lines.length - 1];
  const m = BLOCKED_LINE_RE.exec(last);
  if (!m) return null;
  const q = m[1].trim().slice(0, BLOCKED_QUESTION_MAX_CHARS);
  return q || null;
}

/** Neutralize Queen control-plane markers at line starts inside worker text so worker output cannot spoof plans. */
export function neutralizeControlMarkers(text) {
  if (typeof text !== "string" || !text) return "";
  return text.replace(QUEEN_MARKER_LINE_RE, "$1[worker-text] $2");
}

/**
 * Zero-token post-batch audit comparing each worker's recorded changed files against its declared `owns`
 * and against every sibling worker's changed files.
 * v2.6.0 Studio: with `studio: { departments, sharedPaths }` every result whose item has a deptId is also checked
 * against the EFFECTIVE owner of each file (deepest folder wins, shared files belong to the Queen), so a parent
 * department editing inside a child department's folder is reported in `ownerViolations`. Files the Queen granted to
 * that job (item.sharedGrants) are allowed. Without `studio` the result has exactly the old shape.
 */
export function auditBatchChanges(results, { caseInsensitive = true, studio = null } = {}) {
  const list = Array.isArray(results) ? results : [];
  const fileOwners = new Map(); // normalized path -> [{ workerId, name, raw }]
  const outOfClaim = [];
  const ownerViolations = [];

  for (const r of list) {
    const files = Array.isArray(r?.diffStat?.files) ? r.diffStat.files : [];
    if (!files.length) continue;
    if (studio && r?.item?.deptId) {
      const granted = new Set(cleanOwns(r.item.sharedGrants, { caseInsensitive }));
      const { violations } = effectiveAuditChanges(files, r.item.deptId, studio, { caseInsensitive });
      const bad = violations.filter((v) => !granted.has(normalizeOwnedPath(v.path, { caseInsensitive, file: true })));
      if (bad.length) ownerViolations.push({ workerId: r.workerId, name: r.name || r.workerId, deptId: r.item.deptId, violations: bad });
    }
    const owns = cleanOwns(r?.item?.owns, { caseInsensitive });
    const bad = [];
    const seen = new Set();
    for (const f of files) {
      const norm = normalizeOwnedPath(f, { caseInsensitive, file: true });
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      if (!fileOwners.has(norm)) fileOwners.set(norm, []);
      fileOwners.get(norm).push({ workerId: r.workerId, name: r.name || r.workerId, raw: String(f) });
      if (owns.length && !owns.some((o) => pathsOverlap(norm, o) && (norm === o || norm.startsWith(`${o}/`)))) {
        bad.push(String(f));
      }
    }
    if (bad.length) outOfClaim.push({ workerId: r.workerId, name: r.name || r.workerId, files: bad });
  }

  const overlaps = [];
  for (const [norm, editors] of fileOwners.entries()) {
    const unique = [];
    const ids = new Set();
    for (const e of editors) {
      if (!ids.has(e.workerId)) { ids.add(e.workerId); unique.push(e); }
    }
    if (unique.length >= 2) overlaps.push({ file: unique[0].raw || norm, norm, workers: unique });
  }

  return studio ? { overlaps, outOfClaim, ownerViolations } : { overlaps, outOfClaim };
}

/**
 * Format the batch overlap/out-of-claim audit (plus the v2.1.7 fix-bee regression-guard gate, audit.guardGate) as a
 * concise, hard-capped block for Queen review (whole lines only).
 */
export function formatAuditBlock(audit, maxChars = REVIEW_FLAGS_MAX_CHARS) {
  const overlaps = audit?.overlaps || [];
  const outOfClaim = audit?.outOfClaim || [];
  const ownerViolations = audit?.ownerViolations || [];
  const gateLines = formatFixGuardGateLines(audit?.guardGate);
  if (!overlaps.length && !outOfClaim.length && !ownerViolations.length && !gateLines.length) return "";
  const lines = [];
  if (overlaps.length || outOfClaim.length || ownerViolations.length) lines.push("## File overlap & ownership check (read-only — nothing merged automatically)");
  for (const o of overlaps) {
    lines.push(`- OVERLAP: ${o.file} edited by ${o.workers.map((w) => w.name).join(", ")}`);
  }
  for (const c of outOfClaim) {
    const sample = c.files.slice(0, 6).join(", ") + (c.files.length > 6 ? ` (+${c.files.length - 6} more)` : "");
    lines.push(`- OUT OF CLAIM: ${c.name} also touched ${sample}`);
  }
  for (const v of ownerViolations) {
    const sample = v.violations.slice(0, 6).map((x) => `${x.path} (${x.deptId ? `owned by ${x.deptId}` : x.reason})`).join(", ") + (v.violations.length > 6 ? ` (+${v.violations.length - 6} more)` : "");
    lines.push(`- WRONG DEPARTMENT: ${v.name} (${v.deptId}) changed ${sample}`);
  }
  if (gateLines.length) lines.push("## Fix regression-guard check (docs/DESIGN_RULES.md)", ...gateLines);
  const out = [];
  let len = 0;
  for (const line of lines) {
    const add = (out.length ? 1 : 0) + line.length;
    if (len + add > maxChars - 32 && out.length > 1) {
      out.push("- …(more file flags omitted)");
      break;
    }
    out.push(line);
    len += add;
  }
  return out.join("\n");
}
