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

// ---- v2.4 Wave C2: the live plugin host (web/v2_options_panel.js "Open" on an ENABLED plugin).
// The frame document comes from GET /api/plugins/frame (per-plugin HMAC token, CSP `default-src 'none'; sandbox
// allow-scripts`), so the plugin runs in an opaque origin: no HIVEMIND_ACCESS_TOKEN, no vault, no parent DOM, no network.
// It may only call the host methods below, and only those its APPROVED permissions cover.

/** Host method -> the permission it needs. Anything else is refused by createPluginMessageBridge(). */
export const PLUGIN_HOST_METHODS = Object.freeze({ notify: "notifications", "ui.resize": "ui_panel" });
export const PLUGIN_FRAME_MIN_PX = 80;
export const PLUGIN_FRAME_MAX_PX = 800;

function randomNonce() {
  const c = globalThis.crypto;
  if (c && typeof c.getRandomValues === "function") return [...c.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  throw new Error("secure random numbers are unavailable");
}

/** Methods a plugin may call, from its approved permissions only. */
export function allowedHostMethods(approvedPermissions) {
  const ok = new Set(Array.isArray(approvedPermissions) ? approvedPermissions : []);
  return Object.keys(PLUGIN_HOST_METHODS).filter((m) => ok.has(PLUGIN_HOST_METHODS[m]));
}

export function createPluginHost({ api, toast = () => {}, esc = defaultEsc, target } = {}) {
  if (typeof api !== "function") throw new Error("api is required");
  const frames = new Map(); // pluginId -> { iframe, bridge }
  // v2.4.2 R2-M11: a monotonic open generation per plugin. open() / close() / closeAll() bump it, so an earlier open()
  // that is still awaiting its frame URL sees a newer generation and bails out BEFORE it mounts a frame or registers a
  // `message` listener — concurrent opens never leak a duplicate bridge.
  const openGen = new Map(); // pluginId -> generation
  let genSeq = 0;
  const bumpGen = (pluginId) => { const g = ++genSeq; openGen.set(pluginId, g); return g; };

  function close(pluginId) {
    bumpGen(pluginId); // cancels any open() of this plugin still awaiting
    const f = frames.get(pluginId);
    if (!f) return false;
    frames.delete(pluginId);
    try { f.bridge.destroy(); } catch { /* already gone */ }
    try { f.iframe.remove(); } catch { /* detached */ }
    return true;
  }

  /** Mount an enabled plugin's sandboxed frame into `mountEl` and wire its strict bridge. */
  async function open(plugin, mountEl) {
    const id = String(plugin?.id || "");
    if (!id || !mountEl) throw new Error("plugin and mount element are required");
    if (!plugin.enabled) throw new Error("enable the plugin first");
    close(id);
    const gen = bumpGen(id);
    const stale = () => openGen.get(id) !== gen;
    const r = await api(`/api/v2/plugins/${encodeURIComponent(id)}/frame-url`, {});
    if (stale()) return { pluginId: id, methods: [], cancelled: true }; // a newer open() / close() won: register nothing
    if (!isAllowedPluginSrc(r?.url)) throw new Error("the plugin frame URL was rejected");
    mountEl.innerHTML = sandboxIframeHtml(id, r.url, { title: plugin?.manifest?.name || id, esc });
    const iframe = mountEl.querySelector("iframe");
    if (!iframe) throw new Error("plugin frame did not mount");
    const nonce = randomNonce();
    const methods = allowedHostMethods(plugin.approvedPermissions);
    const bridge = createPluginMessageBridge({
      pluginId: id, iframe, nonce, allowedMethods: methods, ...(target !== undefined ? { target } : {}),
      onCall: (method, args) => {
        if (method === "notify") { toast(`${plugin?.manifest?.name || id}: ${String(args?.text ?? "").slice(0, 200)}`, { ms: 2600 }); return true; }
        if (method === "ui.resize") {
          const h = Math.max(PLUGIN_FRAME_MIN_PX, Math.min(PLUGIN_FRAME_MAX_PX, Math.round(Number(args?.height) || 0)));
          iframe.style.height = `${h}px`;
          return h;
        }
        throw new Error("method not available");
      },
    });
    // The plugin learns its id, nonce and allowed methods only from this message (sent into its own window).
    iframe.addEventListener?.("load", () => { try { iframe.contentWindow?.postMessage({ type: "hmd-plugin-init", pluginId: id, nonce, methods }, "*"); } catch { /* frame gone */ } });
    frames.set(id, { iframe, bridge });
    return { pluginId: id, methods };
  }

  const closeAll = () => { for (const id of new Set([...frames.keys(), ...openGen.keys()])) close(id); };
  return { open, close, closeAll, active: () => [...frames.keys()] };
}
