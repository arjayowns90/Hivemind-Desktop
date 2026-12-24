// v2.9.0 Production Contract (docs/DESIGN_RULES.md MTH-01..MTH-08): which method makes each hard part of a project, what
// must be proven before work is scaled up, which rules apply, and every exception those rules have.
//
//  - The contract is data. SQLite holds the approved revision (server/db_store.mjs method_*); the files in docs/production
//    are copies written from it. An edited copy is reported and never read as policy.
//  - Every rule names its exceptions. An exception points at a predicate of the registry below: code, never free text.
//  - A detector entry names a curated detector plus literal words and path globs. Nothing in a contract is ever executed.
//
// Owns: the shape of a contract, its checks and hashes, the fixed exceptions and rules, and the exported copies.
// Does NOT own: storing revisions (db_store.mjs), opening the gate (production_gate.mjs), running detectors (method_checks.mjs).
// Data flow: draft -> canonicalContract -> validateContract -> hash -> stored revision -> export files and role cards.
// Partners: production_gate.mjs, project_wizard.mjs, methods_upgrade.mjs, git_worktrees.mjs (seeds the exports), studio.mjs.
// Rules: MTH-01, MTH-02, MTH-03, MTH-05, MTH-06.
import fs from "node:fs";
import path from "node:path";
import { canonicalJson, sha256Hex } from "./db_store.mjs";
import { validateCaptureCommand, validateVerifierCommand } from "./hill_verify.mjs";
import { arr, isObj } from "./shared_utils.mjs";

// ==== Names, limits and small checks ====
export const METHODS_SCHEMA_VERSION = 1;
export const EXPORT_DIR = "docs/production";
export const EXPORT_FILES = Object.freeze({ methods: `${EXPORT_DIR}/methods.json`, assets: `${EXPORT_DIR}/assets.json`, readme: `${EXPORT_DIR}/PRODUCTION_METHODS.md` });
export const OBLIGATION_ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
export const OBLIGATION_STATES = Object.freeze(["final", "missing", "placeholder"]);
export const ENFORCED_BY = Object.freeze(["detector", "deliverable", "critic", "user"]);
export const GRANTED_BY = Object.freeze(["builtin", "blueprint_approval", "user_click"]);
/** From "nothing is proven" to "done": a ceiling only ever lowers a verdict to an earlier entry. */
export const VERDICTS = Object.freeze(["UNVERIFIED", "MISSING_ASSET", "METHOD_FAILURE_PIVOT", "IMPLEMENTATION_FIX", "POLISH", "PASS"]);
/** What ends a grant. Every grant also ends with its contract revision. */
export const EXPIRY_EVENTS = Object.freeze(["contract_change", "proof_gate", "next_capture", "review_end", "pivot", "revoked"]);
/** The server-owned proof budget of one pillar. A contract may ask for less, never for more. */
export const PROOF_LIMITS = Object.freeze({ maxLaunches: 24, maxNewAssets: 24, defaultLaunches: 12, defaultNewAssets: 6 });
const MAX_LITERAL_CHARS = 60;
const MAX_LIST = 40;
const MAX_CONTRACT_BYTES = 512 * 1024;

const text = (v, max = 400) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
const deepFreeze = (v) => {
  if (v && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    Object.values(v).forEach(deepFreeze);
  }
  return v;
};

// ==== Hashing — the same contract always gives the same hash ====

/** The one form a contract is hashed in: keys sorted at every level, list order kept. */
export const serializeContract = (contract) => canonicalJson(contract);
export const hashContract = (contract) => sha256Hex(serializeContract(contract));
/** Hash of what the contract was derived from (blueprint, answers, references), to see when it is out of date. */
export const hashInputs = (inputs) => sha256Hex(canonicalJson(inputs ?? null));

// ==== Path globs — small, relative and matched without a regular expression from outside ====

/**
 * A project-relative path glob from a contract: letters, digits, "_ . - / space" and the wildcards * ** ?. No drive, no "..",
 * no absolute path, no brackets or other pattern syntax. -> { ok, glob } | { ok: false, reason }
 */
export function validateGlob(glob) {
  if (typeof glob !== "string" || !glob.trim()) return { ok: false, reason: "a path glob must be a text" };
  const g = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (g.length > 200) return { ok: false, reason: "a path glob is limited to 200 characters" };
  if (g.startsWith("/") || /^[a-z]:/i.test(g))
    return { ok: false, reason: `a path glob must be relative to the project: ${g.slice(0, 60)}` };
  if (!/^[\p{L}\p{N}_ .\-/*?()&+,']+$/u.test(g))
    return { ok: false, reason: `a path glob only takes names, / and the wildcards * ** ?: ${g.slice(0, 60)}` };
  const segs = g.split("/");
  if (segs.some((s) => !s || s === "." || s === ".."))
    return { ok: false, reason: `a path glob must not contain empty, . or .. parts: ${g.slice(0, 60)}` };
  if (segs.some((s) => s.includes("**") && s !== "**") || (g.match(/\*/g) || []).length > 12)
    return { ok: false, reason: `** must be a path part of its own: ${g.slice(0, 60)}` };
  return { ok: true, glob: g };
}

/** One path part against * and ?, in linear steps: no regular expression, so no slow pattern exists. */
function partMatches(name, pat) {
  let i = 0;
  let j = 0;
  let star = -1;
  let back = 0;
  while (i < name.length) {
    if (j < pat.length && pat[j] === "*") {
      star = j++;
      back = i;
    } else if (j < pat.length && (pat[j] === "?" || pat[j] === name[i])) {
      i++;
      j++;
    } else if (star >= 0) {
      j = star + 1;
      i = ++back;
    } else return false;
  }
  while (pat[j] === "*") j++;
  return j === pat.length;
}
/** Does a project-relative path match a validated glob? Upper and lower case are the same (Windows). A folder glob covers what is inside. */
export function matchesGlob(file, glob) {
  const parts = String(file ?? "").replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase().split("/").filter(Boolean);
  const pats = String(glob ?? "").toLowerCase().split("/").filter(Boolean);
  if (!parts.length || !pats.length) return false;
  let reach = new Set([0]); // positions in pats that the parts read so far can stand at
  const spread = (set) => {
    for (const p of set) if (pats[p] === "**") set.add(p + 1);
    return set;
  };
  spread(reach);
  for (const part of parts) {
    const next = new Set();
    for (const p of reach) {
      if (p >= pats.length) continue;
      if (pats[p] === "**") next.add(p); else if (partMatches(part, pats[p])) next.add(p + 1);
    }
    if (reach.has(pats.length)) next.add(pats.length); // the glob named a folder above this file
    reach = spread(next);
    if (!reach.size) return false;
  }
  return reach.has(pats.length);
}
export const matchesAny = (file, globs) => arr(globs).some((g) => matchesGlob(file, g));
/** "**", "*", "*.*" ... = the whole project. */
const catchAll = (glob) => !/[\p{L}\p{N}]/u.test(glob);

// ==== Exceptions — the closed list, each with the test that must hold (MTH-02) ====

const byUser = (ctx, grant) => grant?.grantedBy === "user_click";
/**
 * Trusted Exception Predicate Registry. An exception may only name one of these. `holds(ctx, grant)` is asked again at every
 * use; ctx is built by server code (server/production_gate.mjs, server/method_checks.mjs), never from a model's answer.
 */
const P = (id, grantedBy, maxCeiling, recordedAs, expires, about, holds) => ({ id, grantedBy, maxCeiling, recordedAs, expires, about, holds });
export const PREDICATES = deepFreeze(Object.fromEntries([
  P("user_approved_greybox", ["user_click"], "MISSING_ASSET", "temporary", ["proof_gate"], "The user allowed simple stand-ins in named folders until the proof.", byUser),
  P("registered_vector_or_hud", ["blueprint_approval", "user_click"], "PASS", "waived", ["contract_change"], "The approved method draws these vector or HUD parts in code on purpose.", (ctx) => !ctx.path || ctx.inScope === true),
  P("capture_ladder_rung", ["builtin", "user_click"], "PASS", "headed_approved", ["revoked"], "The server takes the proof picture with a real renderer.", (ctx, g) => ctx.serverCapture === true && (g?.grantedBy === "user_click" || ctx.rung === 1)),
  P("approved_playtest", ["user_click"], "PASS", "headed_approved", ["revoked"], "The user approved a visible test window.", byUser),
  P("no_visual_output", ["builtin"], "PASS", "output_proof", ["contract_change"], "This part has nothing to look at; its output is checked instead.", (ctx) => ctx.pillar?.visual === false),
  P("single_maker_connected", ["user_click"], "PASS", "same_maker_review", ["review_end"], "Only one AI maker is connected, so the same maker reviews.", (ctx, g) => byUser(ctx, g) && ctx.makers === 1),
  P("hard_constraint_single_method", ["blueprint_approval", "user_click"], "PASS", "single_candidate", ["contract_change"], "A hard limit leaves one method only.", (ctx) => arr(ctx.pillar?.candidates).length === 1),
  P("local_or_supplied_evidence", ["builtin"], "UNVERIFIED", "provisional", ["proof_gate"], "Facts come from local files or from the user instead of the web, until the proof picture exists.", (ctx) => ctx.captured !== true),
  P("bounded_proof_work", ["builtin"], "PASS", "proof_work", ["proof_gate", "contract_change"], "The small proof job may run while the gate is closed.", (ctx) => ctx.proof === true),
  P("user_continue_unproven", ["user_click"], "UNVERIFIED", "accepted_unproven", ["contract_change", "pivot"], "The user goes on although this part is not proven.", byUser),
  P("user_edited_export", ["user_click"], "UNVERIFIED", "new_revision", ["contract_change"], "The user edited the exported contract; it counts after approval as a new revision.", byUser),
  P("user_supplied_capture", ["user_click"], "UNVERIFIED", "user_supplied", ["next_capture"], "The user supplied the proof picture.", byUser),
  P("user_override_unproven", ["user_click"], "UNVERIFIED", "accepted_unproven", ["contract_change"], "The user switched this rule off for a named part.", byUser),
].map((p) => [p.id, p])));

// ==== Built-in rules and detectors ====

const EX = (predicateId, requiresInstead, scope, grantedBy = PREDICATES[predicateId].grantedBy[0]) => {
  const p = PREDICATES[predicateId];
  return { id: predicateId.replace(/_/g, "-"), predicateId, grantedBy, scope, expires: [...p.expires], requiresInstead, ceiling: p.maxCeiling, recordedAs: p.recordedAs };
};
const OVERRIDE = EX("user_override_unproven", "The user sees it as accepted by them, not as proven.", { kind: "named_part" });
const RULE = (id, title, enforcedBy, ...exceptions) => ({ id, title, type: "rule", enforcedBy, exceptions: [...exceptions, OVERRIDE] });
/** MTH-01..MTH-08. The scopes here are kinds; a grant always names the real folders, pillar or obligations. */
export const BUILTIN_METHOD_RULES = deepFreeze([
  RULE("MTH-01", "Every rule and ban names its exceptions", "deliverable", EX("user_edited_export", "Approve the edit as a new revision.", { kind: "contract" })),
  RULE("MTH-02", "Only the server grants an exception", "deliverable", EX("registered_vector_or_hud", "Name the folders in the approved contract.", { kind: "paths" })),
  RULE("MTH-03", "An undecided method never becomes a plan", "deliverable", EX("hard_constraint_single_method", "Prove the one method like any other.", { kind: "pillar" }), EX("local_or_supplied_evidence", "Say where the facts come from.", { kind: "pillar" })),
  RULE("MTH-04", "Proof comes before scaling", "deliverable", EX("bounded_proof_work", "Stay inside the server's proof budget.", { kind: "pillar" }), EX("user_continue_unproven", "The gate opens as accepted, never as proven.", { kind: "pillar" })),
  RULE("MTH-05", "No silent placeholders", "detector", EX("user_approved_greybox", "Replace the stand-ins before the proof.", { kind: "paths" }), EX("registered_vector_or_hud", "The critic still looks at the result.", { kind: "paths" })),
  RULE("MTH-06", "Proof is a real, current picture", "critic", EX("capture_ladder_rung", "The server takes the picture with a real renderer.", { kind: "capture" }), EX("approved_playtest", "The user looks at the running build.", { kind: "capture" }), EX("no_visual_output", "Check the output of this part instead.", { kind: "pillar" }), EX("user_supplied_capture", "The gate opens as accepted, never as proven.", { kind: "pillar" })),
  RULE("MTH-07", "The server decides the verdict", "critic", EX("single_maker_connected", "The same maker reviews; it can never confirm a method failure.", { kind: "pillar" })),
  RULE("MTH-08", "Merge, tick and gate are separate decisions", "user", EX("user_continue_unproven", "A merge never opens the gate.", { kind: "pillar" })),
]);
const BUILTIN_BY_ID = new Map(BUILTIN_METHOD_RULES.map((r) => [r.id, r]));

/** Curated detectors (server/method_checks.mjs). A contract picks one by id and gives it words and globs. */
export const DETECTORS = deepFreeze({
  literal_token_in_globs: { needs: ["literals", "globs"], tiers: ["block", "flag"] },
  placeholder_wording_scan: { needs: ["globs"], tiers: ["block", "flag"] },
  flat_or_tiny_image: { needs: ["globs"], tiers: ["block", "flag"] },
  forbidden_file_kind: { needs: ["extensions", "globs"], tiers: ["block", "flag"] },
});

// ==== Validation — refuse early and say why (MTH-01) ====

const EXCEPTION_FIELDS = ["id", "predicateId", "grantedBy", "scope", "expires", "requiresInstead", "ceiling", "recordedAs"];
const SCOPE_KEYS = ["paths", "pillarId", "obligationIds", "taskTypes"];
const DETECTOR_KEYS = ["id", "literals", "globs", "extensions", "tier"];

function checkScope(scope, where, out) {
  if (!isObj(scope)) {
    out.push(`${where}: scope must name folders, a pillar or obligations`);
    return;
  }
  const extra = Object.keys(scope).find((k) => !SCOPE_KEYS.includes(k));
  if (extra) out.push(`${where}: unknown scope field "${extra.slice(0, 40)}"`);
  const paths = arr(scope.paths);
  for (const p of paths) { const g = validateGlob(p); if (!g.ok) out.push(`${where}: ${g.reason}`); else if (catchAll(g.glob)) out.push(`${where}: project-wide scope is not allowed ("${g.glob}")`); }
  if (!paths.length && !text(scope.pillarId, 64) && !arr(scope.obligationIds).length)
    out.push(`${where}: project-wide scope is not allowed; name folders, a pillar or obligations`);
}

function checkException(x, where, out, { builtin }) {
  if (!isObj(x)) {
    out.push(`${where}: an exception must be an object`);
    return;
  }
  for (const f of EXCEPTION_FIELDS) { const v = x[f]; if (v == null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length)) out.push(`${where}: missing ${f}`); }
  const p = typeof x.predicateId === "string" && Object.hasOwn(PREDICATES, x.predicateId) ? PREDICATES[x.predicateId] : null;
  if (x.predicateId != null && !p)
    out.push(`${where}: unknown predicateId "${String(x.predicateId).slice(0, 60)}" (only the server's own predicates count)`);
  if (x.grantedBy != null && !GRANTED_BY.includes(x.grantedBy))
    out.push(`${where}: grantedBy must be ${GRANTED_BY.join(", ")}`);
  else if (p && x.grantedBy != null && !p.grantedBy.includes(x.grantedBy))
    out.push(`${where}: ${p.id} can only be granted by ${p.grantedBy.join(" or ")}`);
  if (x.ceiling != null && !VERDICTS.includes(x.ceiling))
    out.push(`${where}: ceiling must be one of ${VERDICTS.join(", ")}`);
  else if (p && x.ceiling != null && VERDICTS.indexOf(x.ceiling) > VERDICTS.indexOf(p.maxCeiling))
    out.push(`${where}: ceiling ${x.ceiling} is above what ${p.id} allows (${p.maxCeiling})`);
  if (p && x.recordedAs != null && x.recordedAs !== p.recordedAs)
    out.push(`${where}: ${p.id} is recorded as "${p.recordedAs}"`);
  const events = Array.isArray(x.expires) ? x.expires : typeof x.expires === "string" ? [x.expires] : [];
  if (x.expires != null && (!events.length || events.some((e) => !EXPIRY_EVENTS.includes(e))))
    out.push(`${where}: expires must be one or more of ${EXPIRY_EVENTS.join(", ")}`);
  if (!builtin && x.scope != null) checkScope(x.scope, where, out);
}

function checkDetector(d, where, out) {
  if (!isObj(d)) {
    out.push(`${where}: a detector must be an object with a curated id`);
    return;
  }
  const extra = Object.keys(d).filter((k) => !DETECTOR_KEYS.includes(k));
  if (extra.length)
    out.push(`${where}: a detector takes no "${extra[0].slice(0, 40)}": patterns and code are never part of a contract`);
  const def = typeof d.id === "string" && Object.hasOwn(DETECTORS, d.id) ? DETECTORS[d.id] : null;
  if (!def) {
    out.push(`${where}: unknown detector "${String(d.id).slice(0, 60)}"`);
    return;
  }
  for (const k of def.needs) if (!arr(d[k]).length) out.push(`${where}: ${d.id} needs ${k}`);
  for (const k of ["literals", "globs", "extensions"]) {
    if (d[k] != null && !Array.isArray(d[k])) out.push(`${where}: ${k} must be a list`);
    if (arr(d[k]).length > MAX_LIST) out.push(`${where}: at most ${MAX_LIST} ${k}`);
  }
  // eslint-disable-next-line no-control-regex
  for (const l of arr(d.literals))
    if (!text(l, MAX_LITERAL_CHARS) || l.trim().length < 3 || /[\u0000-\u001f]/.test(l) || /^\/.*\/[a-z]*$/i.test(l) || /\\[bdswBDSW]|\.\*|\.\+|\(\?|\[\^/.test(l))
      out.push(`${where}: a literal is 3 to ${MAX_LITERAL_CHARS} plain characters, never a pattern: ${String(l).slice(0, 40)}`);
  for (const g of arr(d.globs)) {
    const r = validateGlob(g);
    if (!r.ok) out.push(`${where}: ${r.reason}`);
  }
  for (const e of arr(d.extensions))
    if (typeof e !== "string" || !/^\.[a-z0-9]{1,10}$/i.test(e)) out.push(`${where}: an extension looks like ".svg"`);
  if (d.tier != null && !def.tiers.includes(d.tier)) out.push(`${where}: tier must be ${def.tiers.join(" or ")}`);
}

const ids = (list, what, out) => {
  const seen = new Set();
  for (const x of list) {
    const id = isObj(x) ? x.id : null;
    if (typeof id !== "string" || !OBLIGATION_ID_RE.test(id)) out.push(`${what}: every entry needs a plain id`);
    else if (seen.has(id)) out.push(`${what}: "${id}" is used twice`);
    else seen.add(id);
  }
  return seen;
};
const relFile = (f) => {
  const g = validateGlob(f);
  return g.ok && !/[*?]/.test(g.glob);
};

/** A capture the server builds itself: the contract only gives names and small numbers, never a command. Godot records in the project's own size. */
const ADAPTER_KEYS = { godot: ["adapter", "fps", "frames", "scene", "project"], web: ["adapter", "url", "width", "height"] };
function checkAdapter(c, at, out) {
  const keys = Object.hasOwn(ADAPTER_KEYS, String(c.adapter)) ? ADAPTER_KEYS[c.adapter] : null;
  if (!keys) {
    out.push(`${at}: capture.adapter must be "godot", "web" or "command"`);
    return;
  }
  const extra = Object.keys(c).find((k) => !keys.includes(k));
  if (extra) out.push(`${at}: a ${c.adapter} capture takes no "${extra.slice(0, 40)}"`);
  for (const [k, lo, hi] of [["width", 16, 3840], ["height", 16, 2160], ["fps", 1, 60], ["frames", 2, 600]])
    if (c[k] != null && (!Number.isInteger(c[k]) || c[k] < lo || c[k] > hi))
      out.push(`${at}: capture.${k} must be a whole number from ${lo} to ${hi}`);
  for (const k of ["scene", "project"])
    if (c[k] != null && !relFile(c[k])) out.push(`${at}: capture.${k} must be a plain path inside the project`);
  if (c.adapter === "web") {
    let u = null;
    try { u = new URL(c.url); } catch { /* named below */ }
    if (!u || !["http:", "https:"].includes(u.protocol) || u.username || u.password)
      out.push(`${at}: capture.url must be a normal web address`);
  }
}

/** Problems with a contract in plain words. -> { ok, errors } */
export function validateContract(contract) {
  const out = [];
  if (!isObj(contract)) return { ok: false, errors: ["the contract must be an object"] };
  let size = 0;
  try {
    size = JSON.stringify(contract).length;
  } catch {
    return { ok: false, errors: ["the contract must be plain data"] };
  }
  if (size > MAX_CONTRACT_BYTES) return { ok: false, errors: ["the contract is too large"] };
  if (contract.schemaVersion !== METHODS_SCHEMA_VERSION) out.push(`schemaVersion must be ${METHODS_SCHEMA_VERSION}`);
  if (!["resolved", "unresolved"].includes(contract.status)) out.push('status must be "resolved" or "unresolved"');
  for (const k of ["pillars", "rules", "obligations", "checks"])
    if (contract[k] != null && !Array.isArray(contract[k])) out.push(`${k} must be a list`);
  const pillars = arr(contract.pillars);
  const obligations = arr(contract.obligations);
  const rules = arr(contract.rules);
  if (!pillars.length) out.push("at least one pillar (a hard part that must be proven) is required");
  const pillarIds = ids(pillars, "pillars", out);
  const obligationIds = ids(obligations, "obligations", out);

  for (const p of pillars.filter(isObj)) {
    const at = `pillar ${String(p.id).slice(0, 64)}`;
    if (!text(p.title, 200)) out.push(`${at}: a title is required`);
    if (p.visual != null && typeof p.visual !== "boolean") out.push(`${at}: visual must be true or false`);
    if (p.hasMotion != null && typeof p.hasMotion !== "boolean") out.push(`${at}: hasMotion must be true or false`);
    if (p.references != null && (!Array.isArray(p.references) || p.references.length > 6 || p.references.some((f) => !relFile(f))))
      out.push(`${at}: references must be up to 6 picture files inside the project`);
    const candidates = ids(arr(p.candidates), `${at} candidates`, out);
    if (p.methodId != null && !candidates.has(p.methodId))
      out.push(`${at}: the chosen method must be one of its candidates`);
    if (contract.status === "resolved" && !p.methodId) out.push(`${at}: a resolved contract needs a chosen method`);
    const observables = arr(p.observables);
    ids(observables, `${at} observables`, out);
    for (const o of observables.filter(isObj)) {
      if (!text(o.text, 600)) out.push(`${at}: observable ${o.id} needs a text`);
      if (!["must", "should"].includes(o.level)) out.push(`${at}: observable ${o.id} must be "must" or "should"`);
    }
    if (!observables.some((o) => o?.level === "must")) out.push(`${at}: at least one "must" observable is required`);
    const proof = p.proof;
    if (proof != null && !isObj(proof)) out.push(`${at}: proof must be an object`);
    else if (proof) {
      for (const [k, cap] of [["maxLaunches", PROOF_LIMITS.maxLaunches], ["maxNewAssets", PROOF_LIMITS.maxNewAssets]])
        if (proof[k] != null && (!Number.isInteger(proof[k]) || proof[k] < 0 || proof[k] > cap))
          out.push(`${at}: proof.${k} must be a whole number up to ${cap}`);
      for (const g of arr(proof.paths)) {
        const r = validateGlob(g);
        if (!r.ok) out.push(`${at}: ${r.reason}`);
      }
      if (proof.capture != null) {
        const { adapter = "command", output, width, height, ...cmd } = isObj(proof.capture) ? proof.capture : {};
        if (adapter !== "command") checkAdapter(proof.capture, at, out);
        else {
          const v = validateCaptureCommand(cmd, { resolve: false }); if (!v.ok) out.push(`${at}: capture: ${v.reason}`);
          if (!relFile(output) || !Number.isInteger(width) || !Number.isInteger(height) || width < 16 || height < 16)
            out.push(`${at}: capture needs an output file in the project, a width and a height`);
        }
      }
      for (const [name, c] of [["check", proof.check], ...(isObj(proof.persistence) ? [["persistence.write", proof.persistence.write], ["persistence.read", proof.persistence.read]] : [])])
        if (c != null || name !== "check") {
          const v = validateVerifierCommand(c, { resolve: false });
          if (!v.ok) out.push(`${at}: proof.${name}: ${v.reason}`);
        }
      if (proof.persistence != null && !text(proof.persistence?.expect, 200))
        out.push(`${at}: proof.persistence needs the text that must be found again (expect)`);
    }
  }

  for (const o of obligations.filter(isObj)) {
    const at = `obligation ${String(o.id).slice(0, 64)}`;
    if (!pillarIds.has(o.pillarId)) out.push(`${at}: unknown pillar`);
    if (!OBLIGATION_STATES.includes(o.state)) out.push(`${at}: state must be ${OBLIGATION_STATES.join(", ")}`);
    if (o.required != null && typeof o.required !== "boolean") out.push(`${at}: required must be true or false`);
    if (arr(o.files).some((f) => !relFile(f))) out.push(`${at}: files must be plain paths inside the project`);
    if (o.state === "final" && !arr(o.files).length) out.push(`${at}: a final obligation names its files`);
    for (const g of arr(o.consumers)) {
      const r = validateGlob(g);
      if (!r.ok) out.push(`${at}: ${r.reason}`);
    }
  }

  const ruleIds = ids(rules, "rules", out);
  for (const r of rules.filter(isObj)) {
    const at = `rule ${String(r.id).slice(0, 64)}`;
    const own = BUILTIN_BY_ID.get(r.id) || null;
    if (/^MTH-/i.test(String(r.id)) && !own) out.push(`${at}: MTH ids belong to Hivemind's own rules`);
    if (!text(r.title, 300)) out.push(`${at}: a title is required`);
    if (!["rule", "ban"].includes(r.type)) out.push(`${at}: type must be "rule" or "ban"`);
    if (!ENFORCED_BY.includes(r.enforcedBy)) out.push(`${at}: enforcedBy must be ${ENFORCED_BY.join(", ")}`);
    if (!Array.isArray(r.exceptions) || !r.exceptions.length) { out.push(`${at}: exceptions[] is required and must not be empty`); continue; }
    ids(r.exceptions, `${at} exceptions`, out);
    const builtin = Boolean(own) && canonicalJson(own) === canonicalJson(r);
    r.exceptions.forEach((x, i) => checkException(x, `${at}, exception ${isObj(x) && x.id ? x.id : i + 1}`, out, { builtin }));
    if (own && !builtin) out.push(`${at}: a built-in rule cannot be changed`);
    for (const x of r.exceptions.filter(isObj)) if (!builtin && isObj(x.scope)) {
      if (x.scope.pillarId != null && !pillarIds.has(x.scope.pillarId))
        out.push(`${at}: exception ${x.id} names an unknown pillar`);
      for (const id of arr(x.scope.obligationIds))
        if (!obligationIds.has(id)) out.push(`${at}: exception ${x.id} names an unknown obligation`);
    }
    if (r.detector != null) checkDetector(r.detector, at, out);
    else if (r.enforcedBy === "detector" && !own) out.push(`${at}: a rule enforced by a detector needs one`);
    if (r.pillarId != null && !pillarIds.has(r.pillarId)) out.push(`${at}: unknown pillar`);
  }
  const lost = BUILTIN_METHOD_RULES.filter((r) => !ruleIds.has(r.id)).map((r) => r.id);
  if (lost.length) out.push(`the built-in rules ${lost.join(", ")} are missing`);

  const checks = arr(contract.checks);
  ids(checks, "checks", out);
  for (const c of checks.filter(isObj)) {
    if (!text(c.label, 80)) out.push(`check ${c.id}: a label is required`);
    const v = validateVerifierCommand(c.command, { resolve: false });
    if (!v.ok) out.push(`check ${c.id}: ${v.reason}`);
    if (c.mandatory != null && typeof c.mandatory !== "boolean")
      out.push(`check ${c.id}: mandatory must be true or false`);
  }
  return { ok: out.length === 0, errors: [...new Set(out)] };
}

/**
 * Bring a contract draft into its canonical form: Hivemind's own rules are added, the lists exist and the revision is the
 * server's. The content of the draft is never repaired silently; validateContract() names what is wrong.
 */
export function canonicalContract(draft, { revision = null } = {}) {
  const d = isObj(draft) ? structuredClone(draft) : {};
  const given = arr(d.rules);
  const have = new Set(given.map((r) => r?.id));
  return {
    ...d, schemaVersion: d.schemaVersion ?? METHODS_SCHEMA_VERSION, status: d.status ?? (arr(d.pillars).every((p) => p?.methodId) ? "resolved" : "unresolved"),
    ...(revision ? { revision } : {}), pillars: arr(d.pillars), obligations: arr(d.obligations), checks: arr(d.checks),
    rules: [...structuredClone(BUILTIN_METHOD_RULES.filter((r) => !have.has(r.id))), ...given],
  };
}

// ==== Exports — copies for people, compared by hash and never read as policy ====

const pretty = (v) => `${JSON.stringify(JSON.parse(canonicalJson(v)), null, 2)}\n`;
const line = (v, max = 300) => String(v ?? "").replace(/\s+/g, " ").replace(/[`|<>]/g, "'").trim().slice(0, max);

/** The three files of docs/production for one contract, always the same bytes for the same contract. -> { [path]: text } */
export function renderExports(contract) {
  const hash = hashContract(contract);
  const pillars = arr(contract.pillars);
  const obligations = arr(contract.obligations);
  const rules = arr(contract.rules).filter((r) => !BUILTIN_BY_ID.has(r.id));
  const md = [
    "# Production methods", "", `Revision ${contract.revision ?? "?"} · ${contract.status} · ${hash.slice(0, 12)}`, "",
    "Written by Hivemind Desktop from the approved contract in its own database. Edits here change nothing until they are approved as a new revision.", "",
    ...pillars.flatMap((p) => [`## ${line(p.title)}`, "", `- Method: ${line(arr(p.candidates).find((c) => c.id === p.methodId)?.title || p.methodId || "not decided yet")}`, ...arr(p.observables).map((o) => `- ${o.level === "must" ? "Must" : "Should"}: ${line(o.text)}`), ...obligations.filter((o) => o.pillarId === p.id).map((o) => `- Asset ${o.id}: ${o.state}${arr(o.files).length ? ` (${arr(o.files).map((f) => line(f, 120)).join(", ")})` : ""}`), ""]),
    "## Rules", "",
    ...[...rules, ...BUILTIN_METHOD_RULES].flatMap((r) => [`- ${r.id}: ${line(r.title)}`, `  - Exceptions: ${arr(r.exceptions).map((x) => `${x.predicateId} (${x.grantedBy}, at most ${x.ceiling})`).join("; ")}`]), "",
  ].join("\n");
  return { [EXPORT_FILES.methods]: pretty(contract), [EXPORT_FILES.assets]: pretty({ schemaVersion: METHODS_SCHEMA_VERSION, revision: contract.revision ?? null, contractHash: hash, obligations }), [EXPORT_FILES.readme]: md };
}

/** Write the export into a project folder (each file through a temporary one). Returns the written paths. */
export function writeExports(projectDir, contract) {
  const files = renderExports(contract);
  const dir = path.join(projectDir, EXPORT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const back = path.relative(fs.realpathSync.native(projectDir), fs.realpathSync.native(dir));
  if (back.startsWith("..") || path.isAbsolute(back)) throw new Error(`${EXPORT_DIR} leads out of the project folder`);
  for (const [rel, body] of Object.entries(files)) { const abs = path.join(projectDir, rel); const tmp = `${abs}.${process.pid}.tmp`; fs.writeFileSync(tmp, body); fs.renameSync(tmp, abs); }
  return Object.keys(files);
}

const diskHash = (projectDir) => {
  let raw;
  try {
    raw = fs.readFileSync(path.join(projectDir, EXPORT_FILES.methods), "utf8");
  } catch (e) {
    return { missing: e?.code === "ENOENT", hash: null };
  }
  try {
    return { missing: false, hash: hashContract(JSON.parse(raw)) };
  } catch {
    return { missing: false, hash: null };
  } // unreadable = changed
};
/**
 * Does docs/production/methods.json still say what the database says? dbRevision: { contractHash } of the active revision.
 * The file is only hashed here; its content is never returned, so nobody can take it for policy.
 * -> { ok, stale, reason: null | "policy_export_drifted" | "policy_export_missing", diskHash, contractHash }
 * A missing copy cannot mislead anybody: it is reported, but it closes no gate.
 */
export function checkExportDrift(projectDir, dbRevision) {
  const want = dbRevision?.contractHash || null;
  const { missing, hash } = diskHash(projectDir);
  if (!want) return { ok: true, stale: false, reason: null, diskHash: hash, contractHash: null };
  if (missing) return { ok: true, stale: false, reason: "policy_export_missing", diskHash: null, contractHash: want };
  const same = hash === want;
  return { ok: same, stale: !same, reason: same ? null : "policy_export_drifted", diskHash: hash, contractHash: want };
}
/** The exported files that are byte for byte what the server wrote (a merge may ignore exactly these). */
export function untouchedExports(projectDir, contract) {
  const read = (rel) => {
    try { return fs.readFileSync(path.join(projectDir, rel), "utf8").replace(/\r\n/g, "\n"); } catch { return null; }
  };
  return Object.entries(renderExports(contract)).filter(([rel, body]) => read(rel) === body).map(([rel]) => rel);
}

/** What an upgrade found in an older project (server/methods_upgrade.mjs writes it): information for people, never policy. */
export const BASELINE_FILE = `${EXPORT_DIR}/baseline.json`;
/**
 * Every file of docs/production that Hivemind itself wrote: the unchanged exports, and the baseline of an upgrade when it names
 * a contract of this project (hashes: the contract hashes the database knows; a method switch leaves the older one in the file).
 */
export function serverWrittenFiles(projectDir, contract, hashes = []) {
  let base = null;
  try {
    base = JSON.parse(fs.readFileSync(path.join(projectDir, BASELINE_FILE), "utf8"))?.contractHash;
  } catch { /* none, or unreadable: not ours */ }
  return [...untouchedExports(projectDir, contract), ...(typeof base === "string" && hashes.includes(base) ? [BASELINE_FILE] : [])];
}

/**
 * v2.9.1: the files of docs/production as every worktree must hold them: rendered from the approved contract, plus the user's
 * baseline.json when it is one Hivemind wrote. -> { [path]: text or bytes }. Nothing is written here.
 */
export function productionFilesOf(projectDir, contract, hashes = []) {
  const files = renderExports(contract);
  if (serverWrittenFiles(projectDir, contract, hashes).includes(BASELINE_FILE))
    files[BASELINE_FILE] = fs.readFileSync(path.join(projectDir, BASELINE_FILE));
  return files;
}

// ==== Role cards — the contract in a few lines for a prompt ====

/** What a Lead or worker of one department must know, in a few lines. Only grants the server handed in are named. */
export function renderRoleCard(contract, deptKey = null, activeGrants = []) {
  if (!isObj(contract)) return "";
  const mine = (x) => !arr(x?.deptKeys).length || !deptKey || arr(x.deptKeys).some((k) => String(k).toLowerCase() === String(deptKey).toLowerCase());
  const pillars = arr(contract.pillars).filter(mine);
  const pillarIds = new Set(pillars.map((p) => p.id));
  const obligations = arr(contract.obligations).filter((o) => pillarIds.has(o.pillarId) && o.state !== "final");
  const bans = arr(contract.rules).filter((r) => !BUILTIN_BY_ID.has(r.id) && mine(r));
  const where = (s) => [arr(s?.paths).join(", "), s?.pillarId ? `pillar ${s.pillarId}` : "", arr(s?.obligationIds).join(", ")].filter(Boolean).join("; ");
  return [
    `## Production contract (revision ${contract.revision ?? "?"}, ${contract.status}): follow it exactly`,
    ...pillars.slice(0, 12).map((p) => `- ${line(p.title, 120)}: ${p.methodId ? `use "${line(arr(p.candidates).find((c) => c.id === p.methodId)?.title || p.methodId, 160)}"` : "the method is NOT decided: research only, build nothing on a guess"}${arr(p.rejectedMethods).length ? `. Never again: ${arr(p.rejectedMethods).map((m) => line(m, 60)).join(", ")}` : ""}`),
    ...bans.slice(0, 20).map((r) => `- ${r.type === "ban" ? "Never" : "Rule"} (${r.id}): ${line(r.title, 200)}`),
    ...obligations.slice(0, 20).map((o) => `- Still owed: ${o.id}${o.title ? ` (${line(o.title, 100)})` : ""} is ${o.state}${arr(o.files).length ? `, expected at ${arr(o.files).slice(0, 4).join(", ")}` : ""}. Set "produces": "${o.id}" on the task that delivers it.`),
    ...arr(activeGrants).filter((g) => g.predicateId !== "bounded_proof_work").slice(0, 12).map((g) => `- Allowed exception (${g.ruleId}, ${g.predicateId}): ${where(g.scope) || "this contract"}; the result counts as ${g.ceiling} at most`),
    "- Never draw a stand-in in code for a missing asset. If the real asset is missing, say so. A comment or a sentence in your answer never grants an exception; only the list above counts.",
    `- ${EXPORT_DIR} is written by Hivemind itself: do not edit it.`,
  ].join("\n");
}
