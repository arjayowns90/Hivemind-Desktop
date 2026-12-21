// v2.4.4 (BRW-04) Agent Browser approval scopes: pure, dependency-free policy helpers shared by server/state_store.mjs
// (persisted `settings.browserApprovals`) and server/agent_browser.mjs (runtime gate).
//
//  - "origin" (a new site) and "download" (a file download) may be remembered: `allow_site` remembers one origin,
//    `allow_always` turns on the matching all-sites switch. Both stay revocable in Settings › Safety.
//  - "password" (credential / card typing) and "purchase" (checkout / payment) are ONCE-ONLY kinds: they never read
//    the stored policy and can never be persisted. Every such action asks the user, every time (`allow_once` / `deny`).

export const APPROVAL_DECISIONS = Object.freeze(["allow_once", "allow_site", "allow_always", "deny"]);
/** Kinds whose approval may be remembered per site or always (and revoked again in Settings › Safety). */
export const PERSISTABLE_APPROVAL_KINDS = Object.freeze(["origin", "download"]);
/** Kinds that ALWAYS ask, every single time: never persisted, never bypassed by allowAll*. */
export const ONCE_ONLY_APPROVAL_KINDS = Object.freeze(["password", "purchase"]);
export const BROWSER_APPROVAL_ORIGIN_CAP = 200;
export const DEFAULT_BROWSER_APPROVALS = Object.freeze({ allowAllOrigins: false, allowAllDownloads: false, allowedOrigins: Object.freeze([]), allowedDownloadOrigins: Object.freeze([]) });

const httpErr = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** The normalized origin (scheme://host[:port]) of an http(s) URL or origin string, else null. */
export function normalizeApprovalOrigin(value) {
  try {
    const u = new URL(String(value ?? "").trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null;
  } catch { return null; }
}

/** Dedupe + normalize + cap an origin list (the newest entries win when the cap is hit). */
function cleanOrigins(list) {
  const out = [];
  for (const v of Array.isArray(list) ? list : []) {
    const o = normalizeApprovalOrigin(v);
    if (!o) continue;
    const at = out.indexOf(o);
    if (at >= 0) out.splice(at, 1);
    out.push(o);
  }
  return out.slice(-BROWSER_APPROVAL_ORIGIN_CAP);
}

/** A clean copy of a stored policy (anything damaged falls back to the safe default: ask). */
export function normalizeBrowserApprovals(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    allowAllOrigins: r.allowAllOrigins === true,
    allowAllDownloads: r.allowAllDownloads === true,
    allowedOrigins: cleanOrigins(r.allowedOrigins),
    allowedDownloadOrigins: cleanOrigins(r.allowedDownloadOrigins),
  };
}

/**
 * The user's card decision for one approval kind -> "allow_once" | "allow_site" | "allow_always" | "deny".
 * Bare "allow" stays backwards-compatible ("origin" = allow_site, every other kind = allow_once). Throws 400 for an
 * unknown decision and for ANY attempt to remember a password / purchase approval (never silently elevated).
 */
export function normalizeApprovalDecision(kind, decision) {
  const d = String(decision ?? "").trim().toLowerCase();
  const k = String(kind || "");
  if (d === "allow") return k === "origin" ? "allow_site" : "allow_once";
  if (!APPROVAL_DECISIONS.includes(d)) throw httpErr(`decision must be one of: ${APPROVAL_DECISIONS.join(", ")}`);
  if ((d === "allow_site" || d === "allow_always") && !PERSISTABLE_APPROVAL_KINDS.includes(k)) {
    throw httpErr(`${k || "this"} actions always need a fresh approval: only allow_once or deny`);
  }
  return d;
}

/** Does the STORED policy already allow this kind on this origin? Password / purchase: always false. */
export function policyAllows(policy, kind, origin) {
  if (ONCE_ONLY_APPROVAL_KINDS.includes(kind)) return false;
  const p = normalizeBrowserApprovals(policy);
  const o = normalizeApprovalOrigin(origin);
  if (kind === "origin") return p.allowAllOrigins || Boolean(o && p.allowedOrigins.includes(o));
  if (kind === "download") return p.allowAllDownloads || Boolean(o && p.allowedDownloadOrigins.includes(o));
  return false;
}

/** The policy after a decision (allow_site / allow_always on origin / download only), or null when nothing persists. */
export function policyAfterDecision(policy, kind, origin, decision) {
  if (!PERSISTABLE_APPROVAL_KINDS.includes(kind)) return null;
  const p = normalizeBrowserApprovals(policy);
  const o = normalizeApprovalOrigin(origin);
  if (decision === "allow_always") return { ...p, [kind === "origin" ? "allowAllOrigins" : "allowAllDownloads"]: true };
  if (decision === "allow_site" && o) {
    const key = kind === "origin" ? "allowedOrigins" : "allowedDownloadOrigins";
    return normalizeBrowserApprovals({ ...p, [key]: [...p[key], o] });
  }
  return null;
}

/**
 * Settings › Safety edits: { reset: true } | { allowAllOrigins: bool } | { allowAllDownloads: bool } |
 * { revokeOrigin: url } | { revokeDownloadOrigin: url } -> { policy, revokedOrigins: [..], reset }. Throws 400.
 */
export function applyPermissionsPatch(policy, body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpErr("body must be a JSON object");
  if (body.reset === true) return { policy: normalizeBrowserApprovals(null), revokedOrigins: [], reset: true };
  let p = normalizeBrowserApprovals(policy);
  const revokedOrigins = [];
  let changed = false;
  for (const key of ["allowAllOrigins", "allowAllDownloads"]) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "boolean") throw httpErr(`${key} must be true or false`);
    p = { ...p, [key]: body[key] }; changed = true;
  }
  for (const [field, list] of [["revokeOrigin", "allowedOrigins"], ["revokeDownloadOrigin", "allowedDownloadOrigins"]]) {
    if (!(field in body)) continue;
    const o = normalizeApprovalOrigin(body[field]);
    if (!o) throw httpErr(`${field} must be an http(s) origin`);
    p = { ...p, [list]: p[list].filter((x) => x !== o) }; changed = true;
    if (field === "revokeOrigin") revokedOrigins.push(o);
  }
  if (!changed) throw httpErr("nothing to change: send reset, allowAllOrigins, allowAllDownloads, revokeOrigin or revokeDownloadOrigin");
  return { policy: p, revokedOrigins, reset: false };
}
