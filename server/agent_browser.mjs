// v2.3 (BRW-03 / BRW-04) Agent browser bridge: every AI model and every bee drives the user's ONE real, signed-in native
// WebView2 Browser (src-tauri/src/native_browser.rs) — never a hidden second browser.
//
//  - The server never touches a page itself. A request goes out over SSE ("agent_browser_request", unique requestId) to
//    the main desktop window that hosts the native Browser; that window runs the Tauri command and POSTs the result back
//    (POST /api/browser/agent-result). No connected host, or no answer within the bounded timeout = an honest error.
//  - Bees get a short-lived per-run HIVEMIND_BROWSER_TOKEN (32 random bytes) instead of HIVEMIND_ACCESS_TOKEN (BG-02).
//    It is accepted ONLY on /api/agent-browser/action and /api/agent-browser/snapshot and revoked when the run ends.
//  - Approval gates: the first action on a new origin needs a one-time per-origin user approval (per chat / scope), and
//    sensitive actions (password / credential typing, downloads, checkout / payment / purchase) ALWAYS need an explicit
//    approval, every time. Read-only snapshot / scroll / wait on an approved origin never prompt.
//  - Agent tabs are always normal tabs (never private) in the background: the user's tab in front is never hijacked.
//  - v2.4.1 "Watch Agent": while a bee's token drives its agent tab, every window gets `agent_browser_active`
//    { active: true, tabId, url, action, threadId, label } (sent when a request starts and again with the page it
//    reached); { active: false, tabId, threadId } follows when the run ends and its token is revoked. The chat box
//    shows a "Watch Agent" pill that switches the Browser to that live tab on demand (never automatically).
import crypto from "node:crypto";
import { validateBrowserUrl } from "./browser_engine.mjs";

export const AGENT_BROWSER_SCOPED_PATHS = Object.freeze(["/api/agent-browser/action", "/api/agent-browser/snapshot"]);
export const AGENT_BROWSER_ACTIONS = Object.freeze(["navigate", "snapshot", "click", "type", "press_key", "scroll", "wait"]);
/** Actions that never change a page: no prompt once their origin is approved (wait never prompts at all). */
export const READ_ONLY_ACTIONS = Object.freeze(["snapshot", "scroll", "wait"]);
export const AGENT_KEYS = Object.freeze(["Enter", "Escape", "Tab", "Backspace", "ArrowDown", "ArrowUp", "Space"]);
export const SENSITIVE_KINDS = Object.freeze(["password", "download", "purchase"]);
export const BROWSER_TOKEN_ENV = "HIVEMIND_BROWSER_TOKEN";
export const BROWSER_URL_ENV = "HIVEMIND_BROWSER_URL";
export const BROWSER_TOKEN_HEADER = "x-hivemind-browser-token";
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
export const CHAT_AGENT_TAB = "agent-chat";
export const TEXT_MAX = 4000;
export const SELECTOR_MAX = 512;

const httpErr = (msg, status = 400) => Object.assign(new Error(msg), { status });
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

/** True for the only two routes a scoped browser token may call. */
export const isScopedBrowserPath = (p) => AGENT_BROWSER_SCOPED_PATHS.includes(String(p || ""));

/** The origin (scheme://host[:port]) of an http(s) URL, else null. */
export function originOf(url) {
  try { const u = new URL(String(url || "")); return u.protocol === "http:" || u.protocol === "https:" ? u.origin : null; } catch { return null; }
}

/** The background agent tab of a scope: `agent-<10 hex>` (a valid native tab id; never a user tab). */
export const agentTabId = (scope) => (scope ? `agent-${sha(scope).slice(0, 10)}` : CHAT_AGENT_TAB);

const DOWNLOAD_RE = /\.(?:exe|msi|zip|dmg|apk|bat|cmd|ps1|scr|7z|rar|iso)(?:[?#]|$)/i;
const PASSWORD_HINT_RE = /pass(?:word|wd|code)?\b|\bpwd\b|\bcvc\b|\bcvv\b|card.?number|\bcc-|credit.?card|\botp\b|one.?time/i;
const PURCHASE_HINT_RE = /\b(?:buy|checkout|check-out|purchase|place.?order|pay(?:ment)?|subscribe|complete.?order)\b/i;

/**
 * Server-side pre-check (the native command does the real DOM check): returns "password" | "download" | "purchase" | null
 * for a request that is obviously sensitive from its own arguments.
 */
export function sensitiveFromRequest(action, args = {}) {
  if (action === "navigate" && DOWNLOAD_RE.test(String(args.url || ""))) return "download";
  if (action === "type" && PASSWORD_HINT_RE.test(String(args.selector || ""))) return "password";
  if (action === "click" && DOWNLOAD_RE.test(String(args.selector || ""))) return "download";
  if (action === "click" && PURCHASE_HINT_RE.test(String(args.selector || ""))) return "purchase";
  return null;
}

const cleanSelector = (v) => {
  const s = String(v ?? "").trim();
  if (!s) throw httpErr("a selector (CSS selector or a ref number from snapshot) is required");
  if (s.length > SELECTOR_MAX) throw httpErr(`selector is too long (max ${SELECTOR_MAX} characters)`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw httpErr("selector must not contain control characters");
  return s;
};
const num = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dflt; };

/** Validate one agent action body -> { action, args } (throws 400). URLs are checked with the same policy as the panel. */
export function normalizeAgentAction(body, { blockedPort = null } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpErr("body must be a JSON object");
  const action = String(body.action || "").trim().toLowerCase();
  if (!AGENT_BROWSER_ACTIONS.includes(action)) throw httpErr(`action must be one of: ${AGENT_BROWSER_ACTIONS.join(", ")}`);
  const args = {};
  if (action === "navigate") args.url = validateBrowserUrl(String(body.url ?? ""), { blockedPort });
  if (action === "click" || action === "type") args.selector = cleanSelector(body.selector ?? body.ref);
  if (action === "type") {
    const text = String(body.text ?? "");
    if (!text) throw httpErr("text is required");
    if (text.length > TEXT_MAX) throw httpErr(`text is too long (max ${TEXT_MAX} characters)`);
    args.text = text;
  }
  if (action === "press_key") {
    const key = String(body.key ?? "").trim();
    if (!AGENT_KEYS.includes(key)) throw httpErr(`key must be one of: ${AGENT_KEYS.join(", ")}`);
    args.key = key;
  }
  if (action === "scroll") { args.dx = num(body.dx, -10_000, 10_000, 0); args.dy = num(body.dy ?? body.amount, -10_000, 10_000, 600); }
  if (action === "wait") {
    args.ms = num(body.ms, 0, 5000, 1000);
    if (body.selector != null && body.selector !== "") args.selector = cleanSelector(body.selector);
  }
  if (action === "snapshot") args.screenshot = body.screenshot !== false;
  return { action, args };
}

/**
 * opts: {
 *   send(type, data): deliver an SSE event to the native Browser host window(s) only,
 *   broadcast(type, data): SSE to every window (approval cards, resolutions),
 *   hostConnected(): is a main desktop window with the native Browser connected?,
 *   blockedPort: number | () => number (Hivemind's own port; never browsable),
 *   saveShot?(dataUrl) -> { path, url } (snapshot screenshots become files, never huge JSON for bees),
 *   requestTimeoutMs?, approvalTimeoutMs?, randomBytes? (tests)
 * }
 */
export function createAgentBrowser({ send = () => {}, broadcast = () => {}, hostConnected = () => false, blockedPort = null, saveShot = null,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS, randomBytes = crypto.randomBytes } = {}) {
  const port = () => { const v = typeof blockedPort === "function" ? blockedPort() : blockedPort; const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const tokens = new Map(); // sha256(token) -> rec
  const pending = new Map(); // requestId -> { resolve, reject, timer }
  const approvals = new Map(); // approvalId -> { rec data, resolve, timer }
  const approvedOrigins = new Map(); // scope -> Set(origin)
  const pages = new Map(); // scope -> { tabId, url }
  const active = new Map(); // scope -> last agent_browser_active payload (v2.4.1 Watch Agent)

  // ---------------------------------------------------------------- scoped tokens
  function mintToken({ scope = null, threadId = null, label = "" } = {}) {
    const token = randomBytes(32).toString("hex");
    const id = `abt_${randomBytes(6).toString("hex")}`;
    const rec = { id, hash: sha(token), scope: scope ? String(scope) : `token:${id}`, threadId: threadId || null, label: String(label || "").slice(0, 80), createdAt: Date.now() };
    tokens.set(rec.hash, rec);
    return { token, id, scope: rec.scope, revoke: () => revokeToken(id) };
  }
  /** Revoke by token id or by the raw token. Returns true when something was revoked. */
  function revokeToken(idOrToken) {
    const key = String(idOrToken || "");
    let gone = tokens.get(sha(key)) || null;
    if (gone) tokens.delete(gone.hash);
    else for (const [h, rec] of tokens) if (rec.id === key) { tokens.delete(h); gone = rec; break; }
    if (!gone) return false;
    endActive(gone.scope);
    return true;
  }

  // ---------------------------------------------------------------- v2.4.1 Watch Agent state
  /** A bee's agent tab is (still) working: tell every window (the pill above the chat box). */
  function markActive(rec, { tabId, url = "", action = "" }) {
    const payload = { active: true, tabId, url: String(url || ""), action: String(action || ""), threadId: rec.threadId || null, label: rec.label || "" };
    const prev = active.get(rec.scope);
    active.set(rec.scope, payload);
    if (!prev || prev.url !== payload.url || prev.action !== payload.action || prev.tabId !== payload.tabId) broadcast("agent_browser_active", payload);
  }
  /** The run behind a scope ended (its last live token was revoked): the pill goes away. */
  function endActive(scope) {
    const cur = active.get(scope);
    if (!cur) return;
    for (const rec of tokens.values()) if (rec.scope === scope) return; // another live run still drives this tab
    active.delete(scope);
    broadcast("agent_browser_active", { active: false, tabId: cur.tabId, threadId: cur.threadId });
  }
  /** Live agent tabs (replayed to a window that (re)connects). */
  const listActive = () => [...active.values()];
  /** The live token record for a raw token (constant-time compare of the hashes), or null. */
  function authenticate(raw) {
    const s = String(raw || "");
    if (s.length < 32 || s.length > 256) return null;
    const h = sha(s);
    const rec = tokens.get(h);
    if (!rec) return null;
    const a = Buffer.from(rec.hash, "hex"); const b = Buffer.from(h, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? rec : null;
  }

  // ---------------------------------------------------------------- SSE request / response bridge
  /** Send one request to the native Browser host and wait (bounded) for its answer. Never falls back to anything else. */
  function request(payload, { timeoutMs = requestTimeoutMs } = {}) {
    if (!hostConnected()) {
      return Promise.reject(httpErr("the Hivemind Browser is not available: open Hivemind Desktop's main window (the built-in Browser lives there)", 409));
    }
    const requestId = `abr_${randomBytes(9).toString("hex")}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(httpErr("the Hivemind Browser did not answer in time", 504)); }, timeoutMs);
      timer.unref?.();
      pending.set(requestId, { resolve, reject, timer });
      try { send("agent_browser_request", { requestId, ...payload }); } catch (e) { clearTimeout(timer); pending.delete(requestId); reject(e); }
    });
  }
  /** POST /api/browser/agent-result from the host window. False = unknown / already settled request. */
  function deliver(body) {
    const id = String(body?.requestId || "");
    const p = pending.get(id);
    if (!p) return false;
    pending.delete(id); clearTimeout(p.timer);
    if (body.ok === false && !body.result?.needsApproval) p.reject(httpErr(String(body.error || "the Hivemind Browser could not do that").slice(0, 500), 502));
    else p.resolve(body.result && typeof body.result === "object" ? body.result : {});
    return true;
  }

  // ---------------------------------------------------------------- approvals
  const isOriginApproved = (scope, origin) => Boolean(origin && approvedOrigins.get(scope)?.has(origin));
  function approveOrigin(scope, origin) {
    if (!origin) return;
    if (!approvedOrigins.has(scope)) approvedOrigins.set(scope, new Set());
    approvedOrigins.get(scope).add(origin);
  }
  /** Ask the user (inline chat card). Resolves true (allowed) / false (denied or timed out). */
  function requestApproval({ scope, threadId = null, origin = null, kind = "origin", action = "", detail = "", label = "" }) {
    const approvalId = `aba_${randomBytes(9).toString("hex")}`;
    const card = { approvalId, scope, threadId, origin, kind, action, detail: String(detail || "").slice(0, 300), label: String(label || "").slice(0, 80), at: Date.now() };
    return new Promise((resolve) => {
      const timer = setTimeout(() => settle(approvalId, "expired"), approvalTimeoutMs);
      timer.unref?.();
      approvals.set(approvalId, { card, resolve, timer });
      broadcast("agent_browser_approval", card);
    });
  }
  function settle(approvalId, status) {
    const a = approvals.get(String(approvalId || ""));
    if (!a) return null;
    approvals.delete(a.card.approvalId); clearTimeout(a.timer);
    const allowed = status === "allowed";
    if (allowed && a.card.kind === "origin") approveOrigin(a.card.scope, a.card.origin);
    broadcast("agent_browser_approval_resolved", { approvalId: a.card.approvalId, threadId: a.card.threadId, status });
    a.resolve(allowed);
    return { approvalId: a.card.approvalId, status };
  }
  const approve = (approvalId) => settle(approvalId, "allowed");
  const deny = (approvalId) => settle(approvalId, "denied");
  const listApprovals = () => [...approvals.values()].map((a) => a.card);

  const pageOf = (scope) => { if (!pages.has(scope)) pages.set(scope, { tabId: agentTabId(scope), url: "" }); return pages.get(scope); };
  const finishShot = (res) => {
    if (!res || typeof res.screenshot !== "string" || !res.screenshot.startsWith("data:image/")) return res;
    const out = { ...res }; delete out.screenshot;
    if (saveShot) { try { const s = saveShot(res.screenshot); out.screenshotPath = s.path; out.screenshotUrl = s.url; } catch { /* the text snapshot alone still helps */ } }
    return out;
  };

  /** One gated action for a bee holding a scoped token. Throws errors with .status (400 / 403 / 409 / 502 / 504). */
  async function runAction(rec, body) {
    if (!rec) throw httpErr("unauthorized: a valid HIVEMIND_BROWSER_TOKEN is required", 401);
    const { action, args } = normalizeAgentAction(body, { blockedPort: port() });
    const scope = rec.scope;
    const pg = pageOf(scope);
    const who = rec.label || "A bee";
    const origin = action === "navigate" ? originOf(args.url) : originOf(pg.url);
    if (action !== "navigate" && action !== "wait" && !pg.url) throw httpErr("the agent tab has no page yet — run navigate <url> first", 409);
    if (action !== "wait" && !isOriginApproved(scope, origin)) {
      const ok = await requestApproval({ scope, threadId: rec.threadId, origin, kind: "origin", action, label: who, detail: `${who} wants to ${action === "navigate" ? "open" : action} ${origin} in your signed-in Hivemind Browser` });
      if (!ok) throw httpErr(`the user did not allow browsing ${origin}`, 403);
    }
    let approvedSensitive = false;
    const pre = sensitiveFromRequest(action, args);
    if (pre) {
      const ok = await requestApproval({ scope, threadId: rec.threadId, origin, kind: pre, action, label: who, detail: `${who} wants to ${action} (${pre}) on ${origin}: ${args.selector || args.url || ""}` });
      if (!ok) throw httpErr(`the user did not allow this ${pre} action`, 403);
      approvedSensitive = true;
    }
    const call = () => request({ action, ...args, tabId: pg.tabId, threadId: rec.threadId, background: true, private: false, approvedSensitive });
    markActive(rec, { tabId: pg.tabId, url: action === "navigate" ? args.url : pg.url, action });
    let res = await call();
    if (res?.needsApproval) {
      const kind = SENSITIVE_KINDS.includes(res.needsApproval) ? res.needsApproval : "purchase";
      const ok = await requestApproval({ scope, threadId: rec.threadId, origin, kind, action, label: who, detail: `${who} wants to ${action} a ${kind} element on ${origin}${res.detail ? `: ${res.detail}` : ""}` });
      if (!ok) throw httpErr(`the user did not allow this ${kind} action`, 403);
      approvedSensitive = true;
      res = await call();
      if (res?.needsApproval) throw httpErr("the page asked for approval again; stopped", 409);
    }
    const now = res?.pageUrl || res?.url;
    if (typeof now === "string" && originOf(now)) pg.url = now;
    if (tokens.has(rec.hash)) markActive(rec, { tabId: pg.tabId, url: pg.url, action });
    return finishShot({ ...res, action, tabId: pg.tabId });
  }

  /** Chat "open <url>": open in the background agent tab of the signed-in Browser and return a snapshot. */
  async function openAndSnapshot(url, { threadId = null } = {}) {
    const res = await request({ action: "open_and_snapshot", url, threadId, tabId: CHAT_AGENT_TAB, background: true, private: false });
    if (!res || res.ok === false) throw httpErr(String(res?.error || "the Hivemind Browser could not open the page"), 502);
    return res;
  }

  function close() {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(httpErr("server closing", 503)); }
    pending.clear();
    for (const id of [...approvals.keys()]) settle(id, "expired");
    tokens.clear();
    active.clear();
  }

  return {
    mintToken, revokeToken, authenticate, request, deliver, requestApproval, approve, deny, listApprovals, isOriginApproved,
    approveOrigin, runAction, openAndSnapshot, listActive, close,
    get tokenCount() { return tokens.size; },
    get pendingCount() { return pending.size; },
  };
}
