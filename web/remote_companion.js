// Hivemind Remote Companion — phone/browser shell for the v2.0 remote gateway.
// Rules (docs/V2_REMOTE_SECURITY_SPEC.md):
//  - Same-origin relative requests only; no third-party network calls.
//  - Device token lives in sessionStorage only and travels only in the
//    Authorization: Bearer header, never in a URL.
//  - Every server-provided value is escaped with esc() before it touches HTML.
//  - Approval decisions send back the exact `binding` the user was shown.

const TOKEN_KEY = "hmd.remote.token";
const POLL_MS = 5000;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const $ = (id) => document.getElementById(id);

export function esc(value) {
  return String(value ?? "").replace(/[&<>"'`=\/]/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;", "=": "&#61;", "/": "&#47;",
  })[c]);
}

function getToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
}
function setToken(token) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage disabled: token simply won't survive reload */ }
}

class AuthError extends Error {}

async function api(method, path, body) {
  const headers = { Accept: "application/json" };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 401 || res.status === 403) throw new AuthError((data && data.reason) || "unauthorized");
  if (!res.ok) {
    const err = new Error((data && (data.reason || data.error)) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------- views ----------

function showPaired(paired) {
  $("pairView").hidden = paired;
  $("appView").hidden = !paired;
  $("btnDisconnect").hidden = !paired;
}

function listOf(data, key) {
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data[key])) return data[key];
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

function renderStatus(data) {
  const d = data && typeof data === "object" ? data : {};
  const parts = [];
  if (d.version) parts.push(`<span class="badge">v${esc(d.version)}</span>`);
  if ("running" in d || "busy" in d) {
    const busy = !!(d.running ?? d.busy);
    parts.push(`<span class="badge ${busy ? "ok" : ""}">${busy ? "Working" : "Idle"}</span>`);
  }
  if (d.project || d.workspace) parts.push(`<div class="title">${esc(d.project || d.workspace)}</div>`);
  if (d.message || d.summary) parts.push(`<div class="muted">${esc(d.message || d.summary)}</div>`);
  $("statusBody").innerHTML = parts.length ? parts.join(" ") : `<span class="badge ok">Connected</span>`;
}

function renderBees(data) {
  const bees = listOf(data, "bees");
  $("beesList").innerHTML = bees.length
    ? bees.map((b) => {
      const name = b.name || b.cli || b.id || "bee";
      const state = b.state || b.status || "";
      const task = b.task || b.title || "";
      const cls = /error|fail|stall/i.test(state) ? "bad" : /run|work|busy/i.test(state) ? "ok" : "";
      return `<li><div class="row"><span class="title">${esc(name)}</span>${state ? `<span class="badge ${cls}">${esc(state)}</span>` : ""}</div>${task ? `<div class="muted">${esc(task)}</div>` : ""}</li>`;
    }).join("")
    : `<li class="muted">No active bees.</li>`;
}

// Tickets we rendered, keyed by id, so the binding sent back is exactly the
// one the user saw — never re-read from mutable DOM attributes.
const shownTickets = new Map();

function renderApprovals(data) {
  const tickets = listOf(data, "approvals").filter((t) => t && ID_RE.test(String(t.id || "")) && typeof t.binding === "string" && t.binding);
  shownTickets.clear();
  for (const t of tickets) shownTickets.set(String(t.id), { id: String(t.id), binding: t.binding });
  $("approvalsList").innerHTML = tickets.length
    ? tickets.map((t) => {
      const args = Array.isArray(t.args) ? t.args.map((a) => esc(a)).join(" ") : esc(t.args || "");
      const expires = Number(t.expiresAt) ? new Date(Number(t.expiresAt)).toLocaleTimeString() : "";
      return `<li>
        <div class="title">Run command?</div>
        <pre><code>${esc(t.command)} ${args}</code></pre>
        ${t.cwd ? `<div class="muted">in <code>${esc(t.cwd)}</code></div>` : ""}
        <div class="muted">Binding <code>${esc(String(t.binding).slice(0, 16))}&hellip;</code>${expires ? ` · expires ${esc(expires)}` : ""}</div>
        <div class="row">
          <button type="button" class="approve" data-decide="approve" data-ticket="${esc(t.id)}">Approve</button>
          <button type="button" class="deny" data-decide="deny" data-ticket="${esc(t.id)}">Deny</button>
        </div>
      </li>`;
    }).join("")
    : `<li class="muted">Nothing waiting for approval.</li>`;
}

// ---------- polling ----------

let pollTimer = 0;
let inFlight = false;

function setAppError(msg) { $("appError").textContent = msg || ""; }

async function refresh() {
  if (inFlight || !getToken()) return;
  inFlight = true;
  try {
    const [status, bees, approvals] = await Promise.all([
      api("GET", "/remote/status"),
      api("GET", "/remote/bees"),
      api("GET", "/remote/approvals").catch((e) => {
        if (e instanceof AuthError) throw e;
        return { approvals: [] };
      }),
    ]);
    renderStatus(status);
    renderBees(bees);
    renderApprovals(approvals);
    setAppError("");
    $("lastRefresh").textContent = `Updated ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    if (e instanceof AuthError) { disconnect("This device is no longer paired. Enter a new PIN."); return; }
    setAppError(`Can't reach Hivemind Desktop (${e.message}). Retrying…`);
  } finally {
    inFlight = false;
  }
}

function startPolling() {
  stopPolling();
  refresh();
  pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, POLL_MS);
}
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = 0;
}

// ---------- actions ----------

async function pair(event) {
  event.preventDefault();
  const pin = $("pinInput").value.trim();
  $("pairError").textContent = "";
  if (!/^\d{6}$/.test(pin)) { $("pairError").textContent = "Enter the 6-digit PIN."; return; }
  $("btnPair").disabled = true;
  try {
    const data = await api("POST", "/remote/pair", { pin });
    const token = data && typeof data.token === "string" ? data.token : "";
    if (!token) throw new Error("no_token");
    setToken(token);
    $("pinInput").value = "";
    showPaired(true);
    startPolling();
  } catch (e) {
    const reason = e && e.message;
    const msg = reason === "locked_out" ? "Too many attempts. Wait a few minutes and try again."
      : reason === "no_active_pin" ? "No active PIN. Generate a new one on the desktop."
      : reason === "expired" ? "That PIN expired. Generate a new one on the desktop."
      : "Pairing failed. Check the PIN and try again.";
    $("pairError").textContent = msg;
  } finally {
    $("btnPair").disabled = false;
  }
}

async function decide(button) {
  const id = button.getAttribute("data-ticket") || "";
  const decision = button.getAttribute("data-decide") === "approve" ? "approve" : "deny";
  const ticket = shownTickets.get(id);
  if (!ticket || !ID_RE.test(ticket.id)) return;
  const row = button.closest("li");
  row?.querySelectorAll("button").forEach((b) => { b.disabled = true; });
  try {
    await api("POST", `/remote/${decision}/${encodeURIComponent(ticket.id)}`, { binding: ticket.binding });
    setAppError("");
  } catch (e) {
    if (e instanceof AuthError) { disconnect("This device is no longer paired. Enter a new PIN."); return; }
    const reason = e && e.message;
    setAppError(reason === "binding_mismatch" ? "The command changed since it was shown. Not approved."
      : reason === "expired" ? "That request expired."
      : reason === "already_decided" ? "That request was already decided."
      : `Decision failed (${reason}).`);
  }
  refresh();
}

function disconnect(message) {
  stopPolling();
  setToken("");
  shownTickets.clear();
  $("statusBody").textContent = "";
  $("beesList").textContent = "";
  $("approvalsList").textContent = "";
  $("lastRefresh").textContent = "";
  setAppError("");
  showPaired(false);
  $("pairError").textContent = typeof message === "string" ? message : "";
}

function init() {
  $("pairForm").addEventListener("submit", pair);
  $("btnDisconnect").addEventListener("click", () => disconnect(""));
  $("approvalsList").addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest("button[data-decide]") : null;
    if (btn) decide(btn);
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && getToken()) refresh(); });
  if (getToken()) { showPaired(true); startPolling(); } else showPaired(false);
}

if (typeof document !== "undefined") init();
