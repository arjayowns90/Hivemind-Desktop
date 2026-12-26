// Click-to-Spend Gate (v2.11.0, docs/DESIGN_RULES.md MED-01). The only way a paid generation can start.
//
// The user sees one exact request with its price state and clicks. The server keeps a single-use approval for exactly that
// request, in memory only: a restart, an edit, another price, another account or two minutes voids it. It is used up BEFORE
// anything is sent. Nothing in here retries, batches or switches to another service.
import crypto from "node:crypto";

export const APPROVAL_TTL_MS = 2 * 60_000;
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const stable = (v) => (Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v ?? null));
export const requestHash = (v) => crypto.createHash("sha256").update(stable(v)).digest("hex");

/** What the button and the card say. The words "free" and "unlimited" never appear on this route. */
export function priceState(quote) {
  const n = quote && Number.isFinite(Number(quote.credits)) && quote.credits !== null ? Number(quote.credits) : null;
  if (n === null || n < 0) return { kind: "unknown", credits: null, label: "Spend credits (cost unknown)", notice: "Uses credits via MCP. The cost is not known before the run." };
  if (quote.estimate === true) return { kind: "estimate", credits: n, label: "Spend credits (cost unknown)", notice: `Uses credits via MCP. Higgsfield estimates ${n} credits, the real cost can differ.` };
  return { kind: "known", credits: n, label: `Spend ${n} credits`, notice: "Uses credits via MCP." };
}

const BOUND = Object.freeze(["account", "projectId", "shotId", "shotRev", "provider", "tool", "model", "settings", "prompt", "refHashes", "quantity", "price"]);
/** Exactly the facts one click stands for. Anything missing is an error, never a default. */
export function bindRequest(r) {
  for (const k of BOUND) if (r?.[k] === undefined) throw err(500, `the request is missing ${k}`, "incomplete");
  if (r.quantity !== 1) throw err(400, "one generation at a time", "no_batches");
  return Object.fromEntries(BOUND.map((k) => [k, r[k]]));
}

/** `session()` names this launch and this sign-in. It has no default: a gate that is bound to nothing must not exist. */
export function createSpendGate({ now = Date.now, ttlMs = APPROVAL_TTL_MS, session } = {}) {
  if (typeof session !== "function" || !session()) throw err(500, "the spend gate needs the session it belongs to", "incomplete");
  const approvals = new Map(); // token hash -> { hash, sessionKey, expiresAt, price }
  const key = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
  const sweep = () => { for (const [k, a] of approvals) if (a.expiresAt <= now()) approvals.delete(k); };
  return {
    /** Offer one request. An older offer for the same shot is void from here on. */
    offer(request) {
      sweep();
      const bound = bindRequest(request); const token = crypto.randomBytes(32).toString("base64url");
      for (const [k, a] of approvals) if (a.shotId === bound.shotId) approvals.delete(k);
      approvals.set(key(token), { hash: requestHash(bound), shotId: bound.shotId, sessionKey: session(), expiresAt: now() + ttlMs, price: bound.price });
      return { token, expiresAt: now() + ttlMs, price: bound.price };
    },
    /** The click. Atomic: the approval is gone after this call, whatever the outcome is. */
    consume(token, request) {
      const k = key(token); const a = approvals.get(k); approvals.delete(k);
      if (!a) throw err(409, "this offer was already used or is no longer valid; check the price again", "approval_gone");
      if (a.expiresAt <= now()) throw err(409, "this offer has expired; check the price again", "approval_expired");
      if (a.sessionKey !== session()) throw err(409, "the app was restarted or the sign-in changed; check the price again", "approval_gone");
      if (a.hash !== requestHash(bindRequest(request))) throw err(409, "the shot, the settings or the price changed; check the price again", "approval_changed");
      return { price: a.price };
    },
    /** Any edit of a shot voids what was offered for it. */
    voidShot(shotId) { let n = 0; for (const [k, a] of approvals) if (a.shotId === shotId) { approvals.delete(k); n++; } return n; },
    clear: () => approvals.clear(),
    size: () => approvals.size,
  };
}
