// Shared client helpers: JSON API, HTML escaping, provider colors, tiny event bus.
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---- per-launch access token ----
// The desktop shell opens the UI at /#token=<token> (or injects window.__HIVEMIND_TOKEN__). The token is kept in
// sessionStorage (this window only) and #token= is stripped from the address immediately so it never lands in history.
const TOKEN_KEY = "hmd_access_token";
function initToken() {
  let t = null;
  try {
    const h = new URLSearchParams(String(location.hash || "").replace(/^#/, ""));
    const fromHash = h.get("token");
    if (fromHash) {
      t = fromHash;
      h.delete("token");
      const rest = h.toString();
      history.replaceState(history.state, "", `${location.pathname}${location.search}${rest ? `#${rest}` : ""}`);
    }
  } catch { /* no location / history (tests) */ }
  if (!t && typeof window !== "undefined" && typeof window.__HIVEMIND_TOKEN__ === "string" && window.__HIVEMIND_TOKEN__) t = window.__HIVEMIND_TOKEN__;
  try { if (t) sessionStorage.setItem(TOKEN_KEY, t); else t = sessionStorage.getItem(TOKEN_KEY); } catch { /* storage blocked */ }
  return t || null;
}
let accessToken = typeof window !== "undefined" ? initToken() : null;
export const authToken = () => accessToken;
/** Same-origin /api URL with ?token= appended (EventSource and <img> cannot send headers). */
export function withToken(url) {
  const u = String(url || "");
  if (!accessToken || !u.startsWith("/api/") || /[?&]token=/.test(u)) return u;
  return `${u}${u.includes("?") ? "&" : "?"}token=${encodeURIComponent(accessToken)}`;
}

export async function api(path, body, { signal } = {}) {
  const headers = accessToken ? { "x-hivemind-token": accessToken } : {};
  const opts = body === undefined ? { headers } : { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) };
  if (signal) opts.signal = signal; // v1.2.30: cancellable (e.g. the bounded top-bar Refresh)
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data }); // v1.2.5: body kept (e.g. merge conflicts)
  return data;
}

/** v1.2.6: PATCH /api/... with a JSON body and the access token (e.g. PATCH /api/threads/:id { directModel }). */
export async function apiPatch(path, body) {
  const res = await fetch(path, { method: "PATCH", headers: { ...(accessToken ? { "x-hivemind-token": accessToken } : {}), "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

/** v1.2.15: PUT /api/... with a JSON body and the access token (e.g. PUT /api/rules/global { text }). */
export async function apiPut(path, body) {
  const res = await fetch(path, { method: "PUT", headers: { ...(accessToken ? { "x-hivemind-token": accessToken } : {}), "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

/** DELETE /api/... with the access token (v1.2 plugin uninstall). */
export async function apiDelete(path) {
  const res = await fetch(path, { method: "DELETE", headers: accessToken ? { "x-hivemind-token": accessToken } : {} });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data }); // v1.2.5: body kept (e.g. merge conflicts)
  return data;
}

// Fixed categorical order (color follows the provider, never its rank).
export const PROVIDER_COLORS = {
  // v1.2: the exact HiveMind plugin defaults (G-Opus purple, Astra green, Opus gold, Fable coral, Neon blue).
  gclaude: "#a855f7", codex: "#10b981", claude: "#f59e0b", fable: "#f43f5e", gemini: "#3b82f6", qwen: "#06b6d4",
  local: "#94a3b8", copilot: "#e879f9", aider: "#fb923c", opencode: "#f472b6", ollama: "#94a3b8", lmstudio: "#7dd3fc",
};
// v1.1 per-provider custom bar colors (Settings › Appearance & Customizer); "local" covers every local model server.
let colorOverrides = {};
export function setProviderColors(map) { colorOverrides = map && typeof map === "object" ? { ...map } : {}; }
const isLocal = (id) => String(id).startsWith("local:") || id === "ollama" || id === "lmstudio";
export const providerColor = (id) => colorOverrides[id] || (isLocal(id) && colorOverrides.local) || PROVIDER_COLORS[id] || (String(id).startsWith("local:") ? "#94a3b8" : "#9ca3af");
export const SHORT = { gclaude: "G-Opus", claude: "Opus", fable: "Fable", codex: "Astra", gemini: "Neon", qwen: "Qwen", copilot: "Copilot", aider: "Aider", opencode: "OpenCode", ollama: "Ollama", lmstudio: "LM Studio" };
export const NAMES = { gclaude: "Google Claude", claude: "Claude Opus", fable: "Queen Fable", codex: "Codex Astra", gemini: "Google Gemini", qwen: "Qwen Code", copilot: "Copilot", aider: "Aider", opencode: "OpenCode", ollama: "Ollama", lmstudio: "LM Studio" };
export const shortName = (id) => SHORT[id] || String(id).replace(/^local:/, "");
export const longName = (id) => NAMES[id] || String(id).replace(/^local:/, "");

export const fmtPct = (v) => (v == null ? "—" : `${Math.round(v)}%`);
export function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

const subs = new Map();
export const bus = {
  on(type, fn) { if (!subs.has(type)) subs.set(type, new Set()); subs.get(type).add(fn); return () => subs.get(type).delete(fn); },
  emit(type, data) { for (const fn of subs.get(type) || []) { try { fn(data); } catch (e) { console.warn(`[bus:${type}]`, e); } } },
};

let toastTimer = null;
export function toast(text, { error = false, ms = 2600 } = {}) {
  const el = $("#toast");
  if (!el) return;
  const overPage = document.body?.dataset?.browserVisible === "1";
  el.textContent = text;
  el.className = `toast${error ? " err" : ""}${overPage ? " over-page" : ""}`;
  el.hidden = false;
  if (el.style) {
    if (overPage) {
      el.style.bottom = "";
    } else {
      // v1.2.34: a toast floats above the chat box (and its status pills), never over the text being typed
      const box = document.getElementById("composerWrap")?.getBoundingClientRect?.();
      const pills = document.getElementById("chatPills")?.getBoundingClientRect?.();
      const top = box?.height ? Math.min(box.top, pills?.height ? pills.top : box.top) : 0;
      el.style.bottom = top > window.innerHeight * 0.3 ? `${Math.round(window.innerHeight - top + 8)}px` : "";
    }
  }
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
