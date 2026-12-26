// A small client for one remote tool server (MCP, streamable HTTP) — v2.11.0, docs/DESIGN_RULES.md MED-01 / MED-03.
//  - Reads may open a new session once. A paid call is sent exactly once: whatever happens to the answer, it is never repeated.
//  - An error says whether the call left this PC: `sent: false` = it never did, anything else = it did, so whether it
//    started (and cost) something is unknown, also when the service answered with an error.
//  - The token goes to the one configured address; a redirect is an error, never followed.
export const MCP_PROTOCOL_VERSION = "2025-06-18";
const ANSWER_MAX = 8 * 1024 * 1024;
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

/** Whole body as text, stopped at the size limit. For an event stream: stops as soon as the answer with our id is there. */
async function readAnswer(res, id) {
  const sse = /^text\/event-stream\b/i.test(res.headers.get("content-type") || "");
  const pick = (text) => { try { const j = JSON.parse(text); return (Array.isArray(j) ? j : [j]).find((m) => m && m.id === id && (m.result !== undefined || m.error !== undefined)) || null; } catch { return null; } };
  if (!res.body) return null;
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ""; let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) { total += value.length; if (total > ANSWER_MAX) throw err(502, "the service sent an answer that is too large", "bad_answer", { sent: true }); buf += dec.decode(value, { stream: true }); }
      if (sse) {
        buf = buf.replace(/\r\n?/g, "\n");
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const data = buf.slice(0, i).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n"); buf = buf.slice(i + 2);
          const m = data ? pick(data) : null; if (m) return m;
        }
      }
      if (done) return pick(sse ? buf.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n") : buf);
    }
  } finally { reader.cancel().catch(() => {}); }
}

export function createMcpClient({ url, getToken, fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 30_000, clientInfo = { name: "Hivemind Desktop", version: "1" } } = {}) {
  let session = null; // { id, version }
  let opening = null; let seq = 0;

  async function post(message, { token, sess = null, ms = timeoutMs, signal = null }) {
    let r;
    try {
      r = await fetchImpl(url, {
        method: "POST", redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms),
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, ...(sess ? { "mcp-protocol-version": sess.version, ...(sess.id ? { "mcp-session-id": sess.id } : {}) } : {}) },
        body: JSON.stringify(message),
      });
    } catch { throw err(502, "Higgsfield did not answer in time", "no_answer", { sent: true }); }
    if (r.status === 401 || r.status === 403) { void r.body?.cancel?.().catch?.(() => {}); throw err(401, "Higgsfield did not accept the sign-in; sign in again", "signed_out", { sent: true }); }
    if (r.status === 404 && sess?.id) { void r.body?.cancel?.().catch?.(() => {}); if (session === sess) session = null; throw err(502, "the connection to Higgsfield was closed; try again", "session_gone", { sent: true }); }
    if (r.status >= 400 && r.status < 500 && r.status !== 408) { void r.body?.cancel?.().catch?.(() => {}); throw err(502, r.status === 429 ? "Higgsfield asks to slow down; try again later" : `Higgsfield refused the request (HTTP ${r.status})`, "refused", { sent: true }); }
    if (r.status < 200 || r.status >= 300) { void r.body?.cancel?.().catch?.(() => {}); throw err(502, `Higgsfield had a problem (HTTP ${r.status})`, "no_answer", { sent: true }); }
    return r;
  }
  async function open() {
    if (session) return session;
    opening ||= (async () => {
      const id = ++seq; const token = await getToken();
      const r = await post({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo } }, { token });
      const m = await readAnswer(r, id).catch(() => null);
      if (!m?.result) throw err(502, "Higgsfield did not open a connection", "bad_answer", { sent: false });
      const next = { id: r.headers.get("mcp-session-id") || null, version: /^\d{4}-\d\d-\d\d$/.test(m.result.protocolVersion || "") ? m.result.protocolVersion : MCP_PROTOCOL_VERSION };
      const n = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, { token, sess: next }); void n.body?.cancel?.().catch?.(() => {});
      session = next; return next;
    })().finally(() => { opening = null; });
    return opening;
  }
  /** `guard` runs in the same step in which the request leaves: when it throws, nothing was sent. */
  async function request(method, params, { ms, signal, guard = null } = {}) {
    let sess; let token;
    try { sess = await open(); token = await getToken(); guard?.(); } catch (e) { throw Object.assign(e, { sent: false }); } // nothing of this request has left yet
    const id = ++seq;
    const r = await post({ jsonrpc: "2.0", id, method, params }, { token, sess, ms, signal });
    let m; try { m = await readAnswer(r, id); } catch (e) { throw e?.status ? e : err(502, "the answer from Higgsfield broke off", "no_answer", { sent: true }); }
    if (!m) throw err(502, "Higgsfield sent no usable answer", "no_answer", { sent: true });
    if (m.error) throw err(502, "Higgsfield refused the request", "refused", { sent: true });
    return m.result;
  }
  /** For calls that change nothing: one second try, only when the old session had ended. */
  async function read(method, params, opts) { try { return await request(method, params, opts); } catch (e) { if (e?.code !== "session_gone") throw e; return request(method, params, opts); } }
  return {
    async listTools() {
      const out = []; let cursor;
      for (let i = 0; i < 20; i++) { const r = await read("tools/list", cursor ? { cursor } : {}); if (Array.isArray(r?.tools)) out.push(...r.tools); cursor = typeof r?.nextCursor === "string" && r.nextCursor ? r.nextCursor : null; if (!cursor || out.length > 1000) break; }
      return out;
    },
    readTool: (name, args, opts) => read("tools/call", { name, arguments: args }, opts),
    /** A call that may cost something. One request, no second try of any kind. */
    callOnce: (name, args, opts) => request("tools/call", { name, arguments: args }, { ms: 120_000, ...opts }),
    reset() { session = null; },
  };
}
