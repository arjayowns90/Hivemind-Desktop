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
  renderQuestions(d.questions);
  renderPush(d.webPush);
}

// v2.4: Queen Bee's pending choice cards — tap an option (or type an answer) to answer from the phone.
const shownQuestions = new Map();
function renderQuestions(list) {
  const qs = (Array.isArray(list) ? list : []).filter((q) => q && ID_RE.test(String(q.id || "")));
  shownQuestions.clear();
  for (const q of qs) shownQuestions.set(String(q.id), q);
  $("questionsSection").hidden = !qs.length;
  $("questionsList").innerHTML = qs.map((q) => {
    const opts = (Array.isArray(q.options) ? q.options : []).map((o, i) => `<button type="button" data-answer-q="${esc(q.id)}" data-answer-i="${esc(i)}">${esc(o)}</button>`).join("");
    const more = Number(q.more) > 0 ? `<div class="muted">${esc("+" + Number(q.more) + " more question(s) — answer those on the desktop")}</div>` : "";
    return `<li>
      <div class="title">${esc(q.question)}</div>
      <div class="row">` + opts + `</div>
      <form class="row" data-answer-form="${esc(q.id)}" autocomplete="off" novalidate>
        <input type="text" class="answer" maxlength="4000" placeholder="Or type an answer" aria-label="Answer">
        <button type="submit">Send</button>
      </form>` + more + `
    </li>`;
  }).join("");
}

// v2.4: honest Web Push state — plain LAN mode polls; push only ever via the opt-in (HTTPS) setup.
function renderPush(push) {
  const on = !!(push && push.enabled);
  $("pushStatus").textContent = on
    ? "Opt-in Web Push is turned on in Hivemind Desktop, but nothing is pushed to this page: push needs HTTPS with a trusted certificate. This page keeps polling every 5 seconds."
    : "Push is off (the default). This page polls your desktop every 5 seconds over your local network.";
}

// v2.4: live changed files in the active project (paths + line counts only — never file contents).
function renderDiffs(data) {
  const files = listOf(data, "diffs").filter((f) => f && typeof f.path === "string");
  $("diffsList").innerHTML = files.length
    ? files.map((f) => {
      const stat = f.untracked ? "new file" : f.binary ? "binary" : "+" + Number(f.added || 0) + " / -" + Number(f.removed || 0);
      return `<li><div class="row"><code class="title">${esc(f.path)}</code><span class="badge">${esc(stat)}</span></div></li>`;
    }).join("")
    : `<li class="muted">No uncommitted changes in the active project.</li>`;
}

function renderBees(data) {
  const bees = listOf(data, "bees");
  $("beesList").innerHTML = bees.length
    ? bees.map((b) => {
      const name = b.name || b.cli || b.id || "bee";
      const state = b.state || b.status || "";
      const task = b.task || b.title || "";
      const cls = /error|fail|stall/i.test(state) ? "bad" : /run|work|busy/i.test(state) ? "ok" : "";
      const stop = /work|run|busy/i.test(state) && ID_RE.test(String(b.id || "")) ? `<button type="button" class="deny" data-stop-bee="${esc(b.id)}">Stop</button>` : "";
      return `<li><div class="row"><span class="title">${esc(name)}</span>${state ? `<span class="badge ${cls}">${esc(state)}</span>` : ""}` + stop + `</div>${task ? `<div class="muted">${esc(task)}</div>` : ""}</li>`;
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
    const [status, bees, approvals, diffs] = await Promise.all([
      api("GET", "/remote/status"),
      api("GET", "/remote/bees"),
      api("GET", "/remote/approvals").catch((e) => {
        if (e instanceof AuthError) throw e;
        return { approvals: [] };
      }),
      api("GET", "/remote/diffs").catch((e) => {
        if (e instanceof AuthError) throw e;
        return { diffs: [] };
      }),
    ]);
    renderStatus(status);
    renderBees(bees);
    renderApprovals(approvals);
    renderDiffs(diffs);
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

// v2.4: answer a Queen Bee choice card / stop a bee (both need the approve scope; the desktop resolves the same card).
async function sendAnswer(id, answer) {
  if (!ID_RE.test(id) || !shownQuestions.has(id)) return;
  const text = String(answer || "").trim();
  if (!text || text.length > 4000) { setAppError("Enter an answer (up to 4000 characters)."); return; }
  try {
    await api("POST", `/remote/answer/${encodeURIComponent(id)}`, { answer: text });
    setAppError("");
  } catch (e) {
    if (e instanceof AuthError) { disconnect("This device is no longer paired. Enter a new PIN."); return; }
    setAppError(e.message === "not_found" ? "That question was already answered." : `Answer failed (${e.message}).`);
  }
  refresh();
}

async function stopBee(button) {
  const id = button.getAttribute("data-stop-bee") || "";
  if (!ID_RE.test(id)) return;
  button.disabled = true;
  try {
    await api("POST", `/remote/stop/${encodeURIComponent(id)}`, {});
    setAppError("");
  } catch (e) {
    if (e instanceof AuthError) { disconnect("This device is no longer paired. Enter a new PIN."); return; }
    setAppError(e.message === "not_found" ? "That bee already finished." : `Stop failed (${e.message}).`);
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
  $("diffsList").textContent = "";
  $("questionsList").textContent = "";
  $("questionsSection").hidden = true;
  shownQuestions.clear();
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
  $("beesList").addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest("button[data-stop-bee]") : null;
    if (btn) stopBee(btn);
  });
  $("questionsList").addEventListener("click", (e) => {
    const btn = e.target instanceof Element ? e.target.closest("button[data-answer-q]") : null;
    if (!btn) return;
    const q = shownQuestions.get(btn.getAttribute("data-answer-q") || "");
    const opt = q && Array.isArray(q.options) ? q.options[Number(btn.getAttribute("data-answer-i"))] : null;
    if (q && typeof opt === "string") sendAnswer(String(q.id), opt);
  });
  $("questionsList").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target instanceof Element ? e.target.closest("form[data-answer-form]") : null;
    const input = form ? form.querySelector("input.answer") : null;
    if (form && input) sendAnswer(form.getAttribute("data-answer-form") || "", input.value);
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && getToken()) refresh(); });
  if (getToken()) { showPaired(true); startPolling(); } else showPaired(false);
}

if (typeof document !== "undefined") init();
