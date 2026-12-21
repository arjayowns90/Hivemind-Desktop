// Mechanism: Data & Isolation — the Remote Companion resolves the exact desktop card once, exposes metadata only, and
// keeps Web Push opt-in and honest, and the opt-in peer sync listener stays off, allowlisted and token-gated
// (docs/DESIGN_RULES.md RMT-01..RMT-03, docs/V2_REMOTE_SECURITY_SPEC.md).
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "remote_companion",
  mechanism: "Data & Isolation",
  rules: ["remote_companion:approvals-bound-to-cards", "remote_companion:web-push-opt-in", "remote_companion:peer-sync-hardened"],
};

const V2 = "server/v2_routes.mjs";
const fnBody = (src, re) => { const m = re.exec(src); if (!m) return ""; const close = matchParen(src, src.indexOf("(", m.index)); return close < 0 ? "" : blockAfter(src, close); };

export async function run(ctx) {
  const out = [];
  const v2 = stripJsComments(ctx.text(V2) || "");
  const orch = stripJsComments(ctx.text("server/orchestrator.mjs") || "");
  const gw = stripJsComments(ctx.text("server/remote_gateway.mjs") || "");

  // RMT-01: tickets bound to cards, consumed before the card is resolved, 9-route allowlist, metadata-only diffs
  const ap = [];
  const allow = gw.slice(gw.indexOf("export const REMOTE_ROUTE_ALLOWLIST"), gw.indexOf("]);", gw.indexOf("export const REMOTE_ROUTE_ALLOWLIST")));
  const routes = allow.match(/Object\.freeze\(\{ method: "(?:GET|POST)", pattern: "\/remote\/[a-z]+(?:\/:id)?" \}\)/g) || [];
  if (routes.length !== 9 || /Object\.freeze\(\{ method:/g.test(allow.replace(/Object\.freeze\(\{ method: "(?:GET|POST)", pattern: "\/remote\/[a-z]+(?:\/:id)?" \}\)/g, ""))) ap.push("server/remote_gateway.mjs: REMOTE_ROUTE_ALLOWLIST must stay exactly the 9 /remote/* routes");
  const offer = fnBody(orch, /\n\s+offerPermissions\(/);
  const respond = fnBody(orch, /\n\s+async respondPermission\(/);
  if (!/this\.notifyPermission\(\{ type: "offered"/.test(offer)) ap.push("server/orchestrator.mjs: offerPermissions() must notify permission listeners (remote tickets)");
  if ((respond.match(/this\.notifyPermission\(\{ type: "resolved"/g) || []).length < 2) ap.push("server/orchestrator.mjs: respondPermission() must notify `resolved` on allow AND deny so desktop decisions retire tickets");
  const gwCall = v2.slice(v2.indexOf("r.m.createRemoteGatewayServer({"), v2.indexOf("});", v2.indexOf("r.m.createRemoteGatewayServer({")));
  for (const h of ["onApprove:", "onDeny:", "onAnswer:", "onStop:"]) if (!gwCall.includes(h)) ap.push(`${V2}: createRemoteGatewayServer() must receive ${h.slice(0, -1)}`);
  const apply = fnBody(v2, /\basync function applyTicketDecision\(/);
  const consumeAt = apply.indexOf("r.approvals.consume(ticket.id, link.spec)");
  const respondAt = apply.indexOf("o.respondPermission(");
  if (consumeAt < 0 || respondAt < 0 || consumeAt > respondAt) ap.push(`${V2}: applyTicketDecision() must consume() the ticket with its exact bound spec BEFORE resolving the card`);
  if (/\.path\b/.test(fnBody(v2, /\bfunction permissionSpec\(/))) ap.push(`${V2}: permission tickets must carry a label, never a local path`);
  const prov = fnBody(v2, /export function remoteStateProvider\(/);
  if (/diffs\(\)\s*\{\s*return \[\];\s*\}/.test(prov) || !/diffSummary = liveDiffSummary/.test(v2)) ap.push(`${V2}: remoteStateProvider().diffs() must report the live git summary (liveDiffSummary)`);
  const live = fnBody(v2, /export async function liveDiffSummary\(/);
  if (!/"--numstat"/.test(live) || /readFile|"show"|"cat-file"|"--patch"|"-p"/.test(live)) ap.push(`${V2}: liveDiffSummary() must return path + line-count stats only (never file contents)`);
  out.push(verdict("remote_companion:approvals-bound-to-cards", ap));

  // RMT-02: Web Push opt-in, keys local + 0o600, no secrets in the view, honest copy, companion never subscribes
  const wp = [];
  const cfg = fnBody(v2, /\bfunction createWebPushConfig\(/);
  if (!/const cfg = \{ enabled: false,/.test(cfg)) wp.push(`${V2}: Web Push must default to enabled: false`);
  if (!/mode: 0o600/.test(cfg)) wp.push(`${V2}: the Web Push config (VAPID private key) must be written with mode 0o600`);
  const view = cfg.slice(cfg.indexOf("const view = () =>"), cfg.indexOf("return {", cfg.indexOf("const view = () =>") + 20) > 0 ? cfg.indexOf("};", cfg.indexOf("const view = () =>")) + 2 : cfg.length);
  if (!view || /vapidPrivateKeyPem\s*:|subscriptions\s*:|\.\.\.cfg\b/.test(view)) wp.push(`${V2}: the Web Push view must never return the private key or subscription secrets`);
  if (!/delivering: false/.test(view)) wp.push(`${V2}: the Web Push view must honestly report delivering: false from plain LAN mode`);
  if (!/generateKeyPairSync\("ec", \{ namedCurve: "prime256v1" \}\)/.test(fnBody(v2, /export function generateVapidKeys\(/))) wp.push(`${V2}: VAPID keys must be P-256 (prime256v1)`);
  const opt = ctx.text("web/v2_options_panel.js") || "";
  if (!/<input type="checkbox" data-v2o-push-toggle> Turn on Opt-in Web Push/.test(opt)) wp.push("web/v2_options_panel.js: the Opt-in Web Push checkbox must be unchecked by default and clearly labelled");
  const html = ctx.text("web/remote_companion.html") || "";
  if (!/HTTPS/.test(html) || !/push service/i.test(html) || !/offline/i.test(html)) wp.push("web/remote_companion.html: must state the HTTPS + push-service requirement and that LAN mode stays offline");
  const cjs = stripJsComments(ctx.text("web/remote_companion.js") || "");
  if (/serviceWorker\.register|PushManager|pushManager\.subscribe|https?:\/\//.test(cjs)) wp.push("web/remote_companion.js: the LAN companion never registers a service worker, subscribes to push, or calls an absolute URL");
  out.push(verdict("remote_companion:web-push-opt-in", wp));

  // RMT-03 (v2.4 Wave C2): peer sync is off by default, loopback unless LAN is ticked, exactly 3 routes, one-time
  // constant-time invite -> hashed Bearer token, bounded push, closes every connection; never vault / shell / raw data.
  const ps = [];
  const PC = "server/peer_collab.mjs";
  const pc = stripJsComments(ctx.text(PC) || "");
  const at = pc.indexOf("export const PEER_SYNC_ROUTES");
  const block = at < 0 ? "" : pc.slice(at, pc.indexOf("]);", at));
  const entries = block.match(/Object\.freeze\(\{ method: "(?:GET|POST)", path: "[^"]+" \}\)/g) || [];
  const want = ['Object.freeze({ method: "POST", path: "/peer/join" })', 'Object.freeze({ method: "GET", path: "/peer/shared" })', 'Object.freeze({ method: "POST", path: "/peer/push" })'];
  if (entries.length !== 3 || want.some((w) => !entries.includes(w)) || (block.match(/method:/g) || []).length !== 3) ps.push(`${PC}: PEER_SYNC_ROUTES must stay exactly POST /peer/join, GET /peer/shared, POST /peer/push`);
  if (!/const host = lan === true \? "0\.0\.0\.0" : "127\.0\.0\.1";/.test(pc)) ps.push(`${PC}: the peer listener must bind 127.0.0.1 unless the user explicitly ticked LAN`);
  if (!/export const PEER_SYNC_INVITE_TTL_MS = 5 \* 60 \* 1000;/.test(pc)) ps.push(`${PC}: invite codes must expire after 5 minutes`);
  if (!/export const PEER_PUSH_MAX_BYTES = PEER_TRANSFER_MAX_BYTES;/.test(pc) || !/export const PEER_TRANSFER_MAX_BYTES = \d+ \* 1024 \* 1024;/.test(pc)) ps.push(`${PC}: pushed snapshots must stay capped by the one PEER_TRANSFER_MAX_BYTES ceiling (V2M-01)`);
  const hashEq = fnBody(pc, /\bfunction hashEquals\(/);
  if (!/timingSafeEqual\(/.test(hashEq)) ps.push(`${PC}: invite / token hashes must be compared with crypto.timingSafeEqual`);
  const redeem = fnBody(pc, /\n\s+function redeemInvite\(/);
  if (!/hashEquals\(inv\.hash, h\)/.test(redeem) || !/invites = invites\.filter\(\(i\) => i !== match\)/.test(redeem) || !/tokenHash: sha256\(token\)/.test(redeem) || !/randomBytes\(32\)/.test(redeem)) ps.push(`${PC}: redeemInvite() must burn the one-time code (constant-time) and store only the SHA-256 hash of a 32-byte token`);
  if (!/`hms_\$\{randomBytes\(18\)/.test(fnBody(pc, /\n\s+function createInvite\(\)/))) ps.push(`${PC}: invite codes must come from crypto.randomBytes`);
  const handle = fnBody(pc, /\n\s+async function handle\(req, res\) \{/.test(pc) ? /\n\s+async function handle\(req, res\)/ : /$^/);
  const rateAt = handle.indexOf("state.allowJoinAttempt("); const redeemAt = handle.indexOf("state.redeemInvite(");
  if (rateAt < 0 || redeemAt < 0 || rateAt > redeemAt) ps.push(`${PC}: /peer/join must be rate-limited before an invite is checked`);
  if (!/if \(!route \|\| u\.search\) return sendPeerJson\(res, 404,/.test(handle)) ps.push(`${PC}: every non-allowlisted method / path must be a 404`);
  if (!/if \(!peer\) return sendPeerJson\(res, 401,/.test(handle) || handle.indexOf("state.verifyToken(") > handle.indexOf("state.sharedItems()")) ps.push(`${PC}: /peer/shared and /peer/push must verify the Bearer token first (401)`);
  if (!/readPeerBody\(req, PEER_PUSH_MAX_BYTES\)/.test(handle)) ps.push(`${PC}: /peer/push must read at most PEER_PUSH_MAX_BYTES`);
  if (!/srv\.closeAllConnections\?\.\(\)/.test(fnBody(pc, /\n\s+async function stop\(\)/))) ps.push(`${PC}: stop() must closeAllConnections() so disabling peer sync drops every socket`);
  if (/from "node:child_process"|from "\.\/(?:subprocess|keystore|vault\w*|state_store|db_store|browser_vault)\.mjs"|\b(?:spawn|execFile|execSync)\(/.test(pc)) ps.push(`${PC}: peer sync must never reach a shell, the vault, settings or the raw database`);
  for (const m of pc.matchAll(/fs\.readFileSync\(([^,)]+)/g)) if (m[1].trim() !== "file") ps.push(`${PC}: peer code may only read its own state files (found readFileSync(${m[1].trim().slice(0, 40)}))`);
  const startAt = v2.indexOf('if (act === "start") {');
  const creates = [...v2.matchAll(/createPeerSyncServer\(/g)].map((m) => m.index);
  if (creates.length !== 1 || startAt < 0 || creates[0] < startAt || creates[0] > v2.indexOf('if (act === "stop")', startAt)) ps.push(`${V2}: the peer listener may only be created by POST /api/v2/peers/sync/start (never at startup)`);
  if (!/let peerServer = null;/.test(v2) || !/if \(ps\) \{ try \{ await ps\.stop\(\);/.test(fnBody(v2, /\n\s+async function close\(\)/))) ps.push(`${V2}: close() must stop the peer listener`);
  if (!/<input type="checkbox" data-v2o-peer-lan> Allow other devices on my network \(LAN\)/.test(opt) || !/data-v2o-peer-invite disabled>/.test(opt)) ps.push("web/v2_options_panel.js: the peer LAN checkbox must start unchecked and Create Invite disabled until the listener runs");
  out.push(verdict("remote_companion:peer-sync-hardened", ps));
  return out;
}
