// v2.0.0 Phase 4 — Pillar #15: sandboxed plugin iframes + strict postMessage bridge.
// Plugin UIs run in an opaque-origin iframe (sandbox="allow-scripts" only) and talk to the host via a nonce-checked bridge.

const PERMISSION_LABELS = Object.freeze({
  read_project: "Reads project files",
  write_project: "Changes project files",
  network: "Uses internet",
  notifications: "Shows notifications",
  ui_panel: "Adds a panel",
  commands: "Adds commands",
  skills: "Adds skills",
});

function defaultEsc(value) {
  return String(value ?? "").replace(/[&<>"'`]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" })[c]);
}

/** Only loopback http, blob:, or relative /api/plugins/... URLs may back a plugin frame. */
export function isAllowedPluginSrc(srcUrl) {
  if (typeof srcUrl !== "string") return false;
  const s = srcUrl.trim();
  if (!s || s !== srcUrl || /[\s"'<>`\\\u0000-\u001f]/.test(s)) return false;
  if (/^http:\/\/127\.0\.0\.1:\d{1,5}\/[^]*$/.test(s)) {
    const port = Number(/^http:\/\/127\.0\.0\.1:(\d+)/.exec(s)[1]);
    return port > 0 && port < 65536 && !/(^|\/)\.\.(\/|$|\?|#)/.test(s.slice(s.indexOf("/", 7)));
  }
  if (/^blob:http:\/\/127\.0\.0\.1:\d{1,5}\/[0-9a-f-]{8,64}$/i.test(s)) return true;
  if (/^\/api\/plugins\/[A-Za-z0-9._~\-/?=&%]+$/.test(s)) return !/(^|\/)\.\.(\/|$|\?)/.test(s) && !s.startsWith("//");
  return false;
}

export function sandboxIframeHtml(pluginId, srcUrl, { title = "", esc = defaultEsc } = {}) {
  if (!isAllowedPluginSrc(srcUrl)) throw new Error("plugin frame src must be loopback http, blob:, or /api/plugins/...");
  const label = title || `Plugin ${pluginId}`;
  return `<iframe class="plg-frame" data-plg-id="${esc(pluginId)}" title="${esc(label)}" src="${esc(srcUrl)}"`
    + ` sandbox="allow-scripts" referrerpolicy="no-referrer" loading="lazy"`
    + ` allow="clipboard-read 'none'; clipboard-write 'none'; camera 'none'; microphone 'none'; geolocation 'none'"></iframe>`;
}

/**
 * Strict host-side bridge. Accepts only { type: "hmd-plugin-req", id, pluginId, nonce, method, args }
 * from the plugin's own iframe window, and replies { type: "hmd-plugin-res", id, ok, result | error }.
 */
export function createPluginMessageBridge({ pluginId, iframe, allowedMethods, onCall, nonce, target } = {}) {
  if (!pluginId || !iframe || typeof onCall !== "function") throw new Error("pluginId, iframe and onCall are required");
  if (typeof nonce !== "string" || nonce.length < 16) throw new Error("nonce must be a string of at least 16 chars");
  const allowed = allowedMethods instanceof Set ? allowedMethods : new Set(allowedMethods || []);
  let destroyed = false;

  const reply = (win, payload) => { try { win.postMessage(payload, "*"); } catch { /* frame gone */ } };

  function handleMessage(event) {
    if (destroyed || !event) return false;
    const win = iframe.contentWindow;
    if (!win || event.source !== win) return false;
    const d = event.data;
    if (!d || typeof d !== "object" || d.type !== "hmd-plugin-req") return false;
    if (d.pluginId !== pluginId || d.nonce !== nonce) return false;
    if (typeof d.id !== "string" && typeof d.id !== "number") return false;
    const id = d.id;
    if (typeof d.method !== "string" || !allowed.has(d.method)) {
      reply(win, { type: "hmd-plugin-res", id, ok: false, error: "method not allowed" });
      return false;
    }
    Promise.resolve()
      .then(() => onCall(d.method, d.args))
      .then(
        (result) => { if (!destroyed) reply(win, { type: "hmd-plugin-res", id, ok: true, result }); },
        (err) => { if (!destroyed) reply(win, { type: "hmd-plugin-res", id, ok: false, error: String(err?.message || err || "error") }); },
      );
    return true;
  }

  const listenOn = target === undefined ? (typeof window !== "undefined" ? window : null) : target;
  if (listenOn && typeof listenOn.addEventListener === "function") listenOn.addEventListener("message", handleMessage);

  function destroy() {
    destroyed = true;
    if (listenOn && typeof listenOn.removeEventListener === "function") listenOn.removeEventListener("message", handleMessage);
  }
  return { handleMessage, destroy };
}

export function permissionLabel(permId) {
  return Object.hasOwn(PERMISSION_LABELS, permId) ? PERMISSION_LABELS[permId] : "Unknown permission";
}

export function permissionBadgeHtml(permId, { esc = defaultEsc } = {}) {
  const known = Object.hasOwn(PERMISSION_LABELS, permId);
  return `<span class="plg-perm${known ? "" : " plg-perm-unknown"}" data-perm="${esc(permId)}">${esc(permissionLabel(permId))}</span>`;
}
