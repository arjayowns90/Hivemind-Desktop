// Sign-in to a remote tool server by client metadata document (CIMD) — v2.11.0, docs/DESIGN_RULES.md MED-03.
//
// Our client id IS the address of a public JSON file (docs/oauth/higgsfield-client-metadata.json on GitHub Pages). There is
// no client registration in here on purpose: the service switches registered clients off on 1 January 2027.
// Authorization code + PKCE S256, a fresh 256-bit state, and one of five fixed loopback callbacks listed in that file.
// Tokens go to the encrypted key store only, and the output scrubber learns every new token before it is used.
import crypto from "node:crypto";
import http from "node:http";
import { DEFAULT_REPO } from "./updater.mjs";

export const CALLBACK_PORTS = Object.freeze([41951, 41952, 41953, 41954, 41955]);
export const CALLBACK_PATH = "/callback";
export const callbackUrl = (port) => `http://127.0.0.1:${port}${CALLBACK_PATH}`;
/** The permanent client id, built from the repo the app updates from. Renaming the repo or account breaks every sign-in. */
export const clientMetadataUrl = (repo = DEFAULT_REPO) => { const [owner, name] = String(repo).split("/"); return `https://${owner.toLowerCase()}.github.io/${name}/oauth/higgsfield-client-metadata.json`; };
export const CLIENT_ID = clientMetadataUrl();
export const SIGN_IN_TTL_MS = 5 * 60_000;
export const TOKEN_BLOB = "higgsfieldOAuth";
const REFRESH_EARLY_MS = 60_000;
const JSON_MAX = 256 * 1024;
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const b64u = (b) => Buffer.from(b).toString("base64url");

/** The saved tokens, for the output scrubber only. */
export async function signInSecretsOf(keystore) {
  let b = null; try { b = JSON.parse((await keystore.getBlob(TOKEN_BLOB)) || "null"); } catch { b = null; }
  return b ? [b.accessToken, b.refreshToken].filter((x) => typeof x === "string" && x) : [];
}
/** Equal without telling how much of it matched. */
export function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ""), "utf8"); const y = Buffer.from(String(b ?? ""), "utf8");
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}
export const pkcePair = (verifier = b64u(crypto.randomBytes(48))) => ({ verifier, challenge: b64u(crypto.createHash("sha256").update(verifier).digest()) });

/** A https address on one of the allowed hosts (or a subdomain), without user info. Throws otherwise. */
export function trustedHttps(raw, hosts, what = "address") {
  let u; try { u = new URL(String(raw)); } catch { throw err(502, `the service sent a bad ${what}`, "bad_discovery"); }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") || !hosts.some((x) => h === x || h.endsWith(`.${x}`))) throw err(502, `the service sent an unexpected ${what}`, "bad_discovery");
  return u.href;
}

export function createMcpOAuth({
  resource, resourceMetadataUrl, hosts, keystore, clientId = CLIENT_ID, scope = "openid email offline_access",
  fetchImpl = (...a) => globalThis.fetch(...a), onTokens = async () => {}, onChange = () => {}, onAccount = () => {}, now = Date.now,
  ports = CALLBACK_PORTS, createServer = http.createServer, ttlMs = SIGN_IN_TTL_MS, timeoutMs = 15_000,
} = {}) {
  let pending = null; // the one open sign-in: { server, state, verifier, redirectUri, meta, timer, port, epoch }
  let bundle; // undefined = not read yet, null = signed out
  let refreshing = null; let lastError = "";
  let epoch = 0; // one per sign-in attempt: a late answer of an older attempt changes nothing
  let signIns = 0; // one per account that is (or stops being) signed in; a token refresh does not count

  async function getJson(url, what) {
    let r; try { r = await fetchImpl(url, { redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) }); } catch { throw err(502, "Higgsfield does not answer right now", "unreachable"); }
    if (r.status !== 200) throw err(502, `Higgsfield did not send its ${what} (HTTP ${r.status})`, "bad_discovery");
    const t = await r.text(); if (t.length > JSON_MAX) throw err(502, `the ${what} is too large`, "bad_discovery");
    try { const j = JSON.parse(t); if (j && typeof j === "object" && !Array.isArray(j)) return j; } catch { /* below */ }
    throw err(502, `the ${what} is not readable`, "bad_discovery");
  }
  /** The first of these standard places that answers with a readable document. */
  async function firstJson(urls, what) {
    let first = null;
    for (const u of new Set(urls)) { try { return await getJson(u, what); } catch (e) { first ||= e; } }
    throw first;
  }
  /** Read-only: who handles the sign-in, and does it accept our kind of client? Everything is checked, nothing is assumed. */
  async function discover() {
    const rm = new URL(resourceMetadataUrl); const res = await firstJson([rm.href, `${rm.origin}/.well-known/oauth-protected-resource`], "sign-in details");
    if (res.resource !== resource) throw err(502, "the service answered for another address", "bad_discovery");
    const issuer = trustedHttps(res.authorization_servers?.[0], hosts, "sign-in server").replace(/\/$/, "");
    const at = new URL(issuer); const sub = at.pathname === "/" ? "" : at.pathname; const known = `${at.origin}/.well-known`;
    const meta = await firstJson([`${known}/oauth-authorization-server${sub}`, `${known}/openid-configuration${sub}`, `${issuer}/.well-known/openid-configuration`], "sign-in server details"); // RFC 8414, then the two OpenID places
    if (String(meta.issuer || "").replace(/\/$/, "") !== issuer) throw err(502, "the sign-in server does not match", "bad_discovery");
    if (meta.client_id_metadata_document_supported !== true) throw err(502, "this service does not accept Hivemind's kind of sign-in right now", "no_cimd");
    if (!meta.code_challenge_methods_supported?.includes("S256") || !meta.token_endpoint_auth_methods_supported?.includes("none")) throw err(502, "this service does not offer the safe sign-in Hivemind needs", "no_pkce");
    const offered = Array.isArray(res.scopes_supported) ? res.scopes_supported : null;
    return {
      issuer, authorizationEndpoint: trustedHttps(meta.authorization_endpoint, hosts, "sign-in page"), tokenEndpoint: trustedHttps(meta.token_endpoint, hosts, "token address"),
      revocationEndpoint: meta.revocation_endpoint ? trustedHttps(meta.revocation_endpoint, hosts, "sign-out address") : null, issRequired: meta.authorization_response_iss_parameter_supported === true,
      scope: offered ? scope.split(" ").filter((s) => offered.includes(s)).join(" ") : scope,
    };
  }

  // ==== Tokens ====
  async function load() { if (bundle === undefined) { const raw = await keystore.getBlob(TOKEN_BLOB); let j = null; try { j = raw ? JSON.parse(raw) : null; } catch { j = null; } bundle = j?.accessToken && j.tokenEndpoint ? j : null; } return bundle; }
  /** Saved first, then known to the scrubber, and only then usable. `still` is asked after the wait: a sign-out or a newer attempt wins. */
  async function save(next, still) { await keystore.setBlob(TOKEN_BLOB, JSON.stringify(next)); if (!still()) { await putBack(); throw err(409, "signed out", "signed_out"); } bundle = next; await onTokens(); return next; }
  /** The key store holds what this window knows again: the sign-in that is still valid, or nothing. */
  const putBack = () => (bundle ? keystore.setBlob(TOKEN_BLOB, JSON.stringify(bundle)) : keystore.clearBlob(TOKEN_BLOB));
  /** A saved address is checked again before a token goes there: the file could be older than today's rules, or damaged. */
  const savedEndpoint = (raw, what) => { try { return trustedHttps(raw, hosts, what); } catch { return null; } };
  async function forget() { signIns++; bundle = null; await keystore.clearBlob(TOKEN_BLOB); await onTokens(); onAccount(); onChange(); }
  /** One token request. Redirects are never followed: the code or refresh token goes to the checked address or nowhere. */
  async function tokenCall(endpoint, form) {
    let r; try { r = await fetchImpl(endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(timeoutMs) }); } catch { throw err(502, "Higgsfield does not answer right now", "unreachable"); }
    const t = (await r.text().catch(() => "")).slice(0, JSON_MAX); let j = null; try { j = JSON.parse(t); } catch { j = null; }
    if (r.status !== 200) throw err(r.status === 400 || r.status === 401 ? 401 : 502, "Higgsfield did not accept the sign-in", ["invalid_grant", "invalid_client"].includes(j?.error) ? j.error : "token_refused");
    if (typeof j?.access_token !== "string" || !j.access_token || !/^bearer$/i.test(String(j.token_type || ""))) throw err(502, "Higgsfield sent no usable sign-in", "bad_token");
    return j;
  }
  /** Who signed in, from the id token of that same direct https answer. Used to name the account and to bind a paid click to it. */
  const accountOf = (idToken) => { try { const c = JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8")); return { id: String(c.sub || ""), label: String(c.email || c.name || "").slice(0, 120) }; } catch { return { id: "", label: "" }; } };
  const bundleOf = (t, base) => ({ ...base, v: 1, accessToken: t.access_token, refreshToken: typeof t.refresh_token === "string" && t.refresh_token ? t.refresh_token : base.refreshToken || null, expiresAt: now() + Math.max(30, Number(t.expires_in) || 3600) * 1000 });

  /** A token that is good for at least a minute. Two callers at once share one refresh, so a rotated token is never used twice. */
  async function accessToken() {
    const b = await load(); if (!b) throw err(401, "sign in to Higgsfield first", "signed_out");
    if (b.expiresAt - now() > REFRESH_EARLY_MS) return b.accessToken;
    if (!b.refreshToken) { if (b.expiresAt > now()) return b.accessToken; await forget(); throw err(401, "the Higgsfield sign-in has ended; sign in again", "signed_out"); }
    const endpoint = savedEndpoint(b.tokenEndpoint, "token address"); if (!endpoint) { await forget(); throw err(401, "the saved Higgsfield sign-in is not usable; sign in again", "signed_out"); }
    refreshing ||= (async () => {
      const mine = signIns; const still = () => mine === signIns;
      try {
        const t = await tokenCall(endpoint, { grant_type: "refresh_token", refresh_token: b.refreshToken, client_id: clientId, resource });
        if (!still()) throw err(401, "signed out", "signed_out"); // Disconnect was clicked meanwhile
        return (await save(bundleOf(t, b), still)).accessToken;
      } catch (e) { if (still() && ["invalid_grant", "invalid_client"].includes(e?.code)) { await forget(); throw err(401, "the Higgsfield sign-in has ended; sign in again", "signed_out"); } throw e; }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  // ==== The sign-in ====
  /** Ends exactly this attempt: a late callback of an older one can never close the page a newer one waits for. */
  function closePending(p = pending) { if (!p) return; if (pending === p) pending = null; clearTimeout(p.timer); try { p.server.close(); p.server.closeAllConnections?.(); } catch { /* closed */ } }
  const listen = (handler, port) => new Promise((resolve, reject) => {
    const s = createServer(handler); const bad = (e) => { try { s.close(); } catch { /* never opened */ } reject(e); };
    s.once("error", bad); s.listen({ port, host: "127.0.0.1", exclusive: true }, () => { s.off("error", bad); s.on("error", () => {}); resolve(s); });
  });
  const page = (res, status, text) => { const body = `<!doctype html><meta charset="utf-8"><title>Hivemind Desktop</title><p style="font:16px system-ui;margin:3rem">${text}</p>`; res.writeHead(status, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body), "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", connection: "close" }); res.end(body); };

  async function onCallback(req, res, port) {
    let u; try { u = new URL(req.url, callbackUrl(port)); } catch { return page(res, 400, "Not found."); }
    if (req.method !== "GET" || u.pathname !== CALLBACK_PATH || String(req.headers.host || "") !== `127.0.0.1:${port}`) return page(res, 404, "Not found.");
    const p = pending;
    if (!p || p.port !== port || !sameSecret(u.searchParams.get("state"), p.state)) return page(res, 400, "This sign-in link is not valid any more. Go back to Hivemind and try again.");
    p.state = ""; // the state counts once, whatever comes next
    const still = () => p.epoch === epoch;
    try {
      const iss = u.searchParams.get("iss");
      if ((p.meta.issRequired || iss !== null) && String(iss || "").replace(/\/$/, "") !== p.meta.issuer) throw err(400, "the answer came from another sign-in server", "bad_issuer");
      if (u.searchParams.get("error")) throw err(400, u.searchParams.get("error") === "access_denied" ? "the sign-in was cancelled on Higgsfield's page" : "Higgsfield refused the sign-in", "refused");
      const code = u.searchParams.get("code"); if (!code || code.length > 4096) throw err(400, "Higgsfield sent no sign-in code", "refused");
      const t = await tokenCall(p.meta.tokenEndpoint, { grant_type: "authorization_code", code, redirect_uri: p.redirectUri, client_id: clientId, code_verifier: p.verifier, resource });
      if (!still()) throw err(400, "the sign-in was cancelled", "cancelled");
      await save(bundleOf(t, { issuer: p.meta.issuer, tokenEndpoint: p.meta.tokenEndpoint, revocationEndpoint: p.meta.revocationEndpoint, account: accountOf(t.id_token), connectedAt: now() }), still); signIns++; onAccount(); // another account may be signed in now: old offers and tool lists are void
      lastError = ""; page(res, 200, "You are signed in. You can close this page and go back to Hivemind Desktop.");
    } catch (e) { if (still()) lastError = e?.status ? e.message : "the sign-in failed"; page(res, 400, "The sign-in did not work. Go back to Hivemind Desktop to see why."); } finally { closePending(p); onChange(); }
  }
  /** Open the first available listed callback and return the page to show. Never a port that is not in the public file. */
  async function begin() {
    cancel(); lastError = ""; const mine = ++epoch;
    const meta = await discover();
    if (mine !== epoch) throw err(409, "another sign-in was started", "superseded");
    for (const port of ports) {
      let server; try { server = await listen((req, res) => { onCallback(req, res, port).catch(() => { try { res.destroy(); } catch { /* gone */ } }); }, port); } catch { continue; }
      if (mine !== epoch) { server.close(); throw err(409, "another sign-in was started", "superseded"); }
      const { verifier, challenge } = pkcePair(); const state = b64u(crypto.randomBytes(32)); const redirectUri = callbackUrl(port);
      const attempt = { server, port, state, verifier, redirectUri, meta, timer: null, epoch: mine };
      attempt.timer = setTimeout(() => { if (attempt.epoch === epoch) { lastError = "the sign-in took longer than 5 minutes"; epoch++; } closePending(attempt); onChange(); }, ttlMs); attempt.timer.unref?.();
      pending = attempt;
      const url = new URL(meta.authorizationEndpoint);
      for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, ...(meta.scope ? { scope: meta.scope } : {}), state, code_challenge: challenge, code_challenge_method: "S256", resource })) url.searchParams.set(k, v);
      onChange();
      return { authorizeUrl: url.href, expiresAt: now() + ttlMs };
    }
    throw err(409, `The sign-in needs one of the ports ${ports[0]} to ${ports.at(-1)} on this PC, and all of them are in use. Close the program that uses them, or use Higgsfield in the browser.`, "ports_busy");
  }
  function cancel() { if (pending) { epoch++; closePending(); onChange(); } }
  /** Signed out here at once. { revoked: false } = Higgsfield did not confirm it, and the panel says so. */
  async function disconnect() {
    const mine = ++epoch; signIns++; closePending(); const b = await load(); await forget(); lastError = ""; if (!b) return { revoked: true };
    const endpoint = b.revocationEndpoint ? savedEndpoint(b.revocationEndpoint, "sign-out address") : null; const token = b.refreshToken || b.accessToken; let revoked = false;
    if (endpoint) { try { const r = await fetchImpl(endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, client_id: clientId }).toString(), signal: AbortSignal.timeout(5000) }); revoked = r.status === 200; void r.body?.cancel?.().catch?.(() => {}); } catch { /* signed out here either way */ } }
    if (!revoked && mine === epoch) { lastError = "Signed out on this PC, but Higgsfield did not confirm it. To be sure, remove Hivemind Desktop in your Higgsfield account."; onChange(); }
    return { revoked };
  }
  return {
    discover, begin, cancel, disconnect, accessToken,
    /** Never a token: only whether, who and until when. */
    async status() { const b = await load(); return { connected: Boolean(b), signingIn: Boolean(pending), account: b?.account?.label || "", error: lastError }; },
    /** Changes with every sign-in and sign-out. Read without a wait, so a paid request can be tied to it up to the last moment. */
    signInId: () => signIns,
    accountId: async () => { const b = await load(); return b ? b.account?.id || `since-${b.connectedAt}` : ""; },
    close() { epoch++; closePending(); },
  };
}
