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

/** DELETE /api/... with the access token (v1.2 plugin uninstall); v2.6.0: an optional JSON body (Studio departments). */
export async function apiDelete(path, body) {
  const auth = accessToken ? { "x-hivemind-token": accessToken } : {};
  const res = await fetch(path, body === undefined ? { method: "DELETE", headers: auth } : { method: "DELETE", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status, data }); // v1.2.5: body kept (e.g. merge conflicts)
  return data;
}

// v2.2.2 single source (docs/DESIGN_RULES.md SET-05): provider labels and colors live ONLY in server/providers_meta.mjs.
// GET /api/state carries them as `providerMeta`; refreshState() hands that to setProviderMeta(), which refills these
// live maps in place (importers keep their references). Never hardcode a provider color or name here.
export const PROVIDER_COLORS = {};
export const SHORT = {};
export const NAMES = {};
/** Providers whose bar color is user-customizable (Settings › Appearance), and their default colors. */
export const PROVIDER_COLOR_KEYS = [];
export const DEFAULT_PROVIDER_COLORS = {};
let fallbackColor = "currentColor";
const refill = (target, entries) => { for (const k of Object.keys(target)) delete target[k]; Object.assign(target, Object.fromEntries(entries)); };
/** Load the canonical provider table ({ providers: { id: { short?, name?, color } }, colorKeys, fallbackColor }). */
export function setProviderMeta(meta) {
  const provs = meta && typeof meta.providers === "object" && meta.providers ? meta.providers : null;
  if (!provs) return false;
  const rows = Object.entries(provs).filter(([, m]) => m && typeof m === "object");
  const hex = (v) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : null);
  refill(PROVIDER_COLORS, rows.filter(([, m]) => hex(m.color)).map(([id, m]) => [id, hex(m.color)]));
  refill(SHORT, rows.filter(([, m]) => typeof m.short === "string" && m.short).map(([id, m]) => [id, m.short]));
  refill(NAMES, rows.filter(([, m]) => typeof m.name === "string" && m.name).map(([id, m]) => [id, m.name]));
  const keys = Array.isArray(meta.colorKeys) ? meta.colorKeys.filter((k) => PROVIDER_COLORS[k]) : [];
  PROVIDER_COLOR_KEYS.splice(0, PROVIDER_COLOR_KEYS.length, ...keys);
  refill(DEFAULT_PROVIDER_COLORS, keys.map((k) => [k, PROVIDER_COLORS[k]]));
  if (hex(meta.fallbackColor)) fallbackColor = hex(meta.fallbackColor);
  return true;
}
// v1.1 per-provider custom bar colors (Settings › Appearance & Customizer); "local" covers every local model server.
let colorOverrides = {};
export function setProviderColors(map) { colorOverrides = map && typeof map === "object" ? { ...map } : {}; }
const isLocal = (id) => String(id).startsWith("local:") || id === "ollama" || id === "lmstudio";
export const providerColor = (id) => colorOverrides[id] || (isLocal(id) && colorOverrides.local) || PROVIDER_COLORS[id] || (String(id).startsWith("local:") && PROVIDER_COLORS.local) || fallbackColor;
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
