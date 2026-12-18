// v2.0.0 Integration Pass 4B: Options › General › Backup & Sync › v2.0 Tools.
// Six compact cards for the v2.0 features: Ad & Tracker Blocker, Remote Companion, Local Plugins, Saved Workflows,
// Account Pool & Extra CLIs, Peer Collaboration. Reuses the Style 2 Grouped Minimalist Card grammar
// (set-sec / opt-card / opt-card-pad / field / bi-* helpers) — no new CSS.
// Privacy: only metadata is rendered. Account config folders, peer token hashes, plugin install folders and any
// token/password fields are never rendered, logged or persisted. Every dynamic string goes through esc().
import { api as defaultApi, esc as defaultEsc, toast as defaultToast } from "./api.js";

export const V2_OPTIONS_ROUTES = Object.freeze({
  adblockStatus: "/api/v2/adblock/status",
  adblockToggle: "/api/v2/adblock/toggle",
  remoteStatus: "/api/v2/remote/status",
  remoteStart: "/api/v2/remote/start",
  remoteStop: "/api/v2/remote/stop",
  remotePin: "/api/v2/remote/pin",
  remoteDevices: "/api/v2/remote/devices",
  remoteRevoke: "/api/v2/remote/revoke",
  remoteCompanion: "/api/v2/remote/companion",
  plugins: "/api/v2/plugins",
  workflows: "/api/v2/workflows",
  accounts: "/api/v2/accounts",
  cliWatcher: "/api/v2/cli-watcher/status",
  peers: "/api/v2/peers",
});

export function v2OptionsCardHtml() {
  return `
    <div class="set-sec" data-v2o-root>
      <h3>Ad &amp; Tracker Blocker</h3>
      <div class="opt-card opt-card-pad">
        <div class="bi-opts">
          <label class="bi-chk"><input type="checkbox" data-v2o-adblock-toggle disabled> Block ads &amp; trackers in Browser tabs</label>
        </div>
        <div class="desc" style="margin:8px 0 0" data-v2o-adblock-out>Loading…</div>
        <p class="desc" style="margin:6px 0 0">Loopback and localhost pages are always exempt, so local previews never break.</p>
      </div>
    </div>

    <div class="set-sec">
      <h3>Remote Companion</h3>
      <div class="opt-card opt-card-pad">
        <div data-v2o-remote-out class="desc" style="margin:0">Loading…</div>
        <div class="bi-opts" style="margin-top:8px">
          <label class="bi-chk"><input type="checkbox" data-v2o-remote-lan> Allow LAN access (phone on same Wi-Fi)</label>
        </div>
        <div class="bi-opts" style="margin-top:8px">
          <button type="button" class="btn-sm" data-v2o-remote-toggle disabled>Start Remote Listener</button>
          <button type="button" class="btn-sm" data-v2o-remote-pin disabled title="Start the remote listener first">Generate 6-digit PIN</button>
        </div>
        <div data-v2o-remote-url-out class="desc" style="margin:8px 0 0"></div>
        <div data-v2o-remote-pin-out></div>
        <div data-v2o-remote-devices-out style="margin-top:8px"></div>
        <p class="desc" style="margin:8px 0 0">Remote access is OFF by default. Unchecked, the listener binds loopback (127.0.0.1) only; LAN access is an explicit opt-in. The companion port serves only the companion page and its approve-only routes — never the main app API. Paired devices can only request actions — every remote command is approve-only in v2.0 (no raw shell).</p>
      </div>
    </div>

    <div class="set-sec">
      <h3>Local Plugins</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Plugins install from local folders only and run sandboxed — they never get access to the password vault or raw app state.</p>
        <div data-v2o-plugins-out>Loading…</div>
      </div>
    </div>

    <div class="set-sec">
      <h3>Saved Workflows</h3>
      <div class="opt-card opt-card-pad">
        <div class="bi-opts" style="margin-bottom:8px">
          <button type="button" class="btn-sm" data-v2o-workflows-refresh>Refresh</button>
        </div>
        <div data-v2o-workflows-out>Loading…</div>
      </div>
    </div>

    <div class="set-sec">
      <h3>Account Pool &amp; Extra CLIs</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Usage across pooled accounts is an advisory combined readout only — sign-in tokens are never read or shown here.</p>
        <div data-v2o-accounts-out>Loading…</div>
        <div data-v2o-cli-out style="margin-top:10px">Loading…</div>
      </div>
    </div>

    <div class="set-sec">
      <h3>Peer Collaboration</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Peer sync is project-scoped and only shares the board, workers and claims — never chats, settings or the password vault.</p>
        <div data-v2o-peers-out>Loading…</div>
      </div>
    </div>`;
}

const errText = (err) => String(err?.message || err || "request failed");
const arr = (v) => (Array.isArray(v) ? v : []);
const emptyHtml = (msg, esc) => `<div class="desc" style="margin:0">${esc(msg)}</div>`;
const errorHtml = (what, err, esc) => `<div class="bi-summary" role="alert">Could not load ${esc(what)}: ${esc(errText(err))}</div>`;
const tag = (text, ok, esc) => `<span class="bi-tag ${ok ? "ok" : "muted"}">${esc(text)}</span>`;
const row = (head, sub, acts = "", attr = "") => `<div class="bi-vrow"${attr}>
      <div class="bi-vmain">
        <div class="bi-vhead">${head}</div>
        ${sub ? `<div class="bi-vsub">${sub}</div>` : ""}
      </div>${acts ? `
      <div class="bi-vacts">${acts}</div>` : ""}
    </div>`;
const list = (rows) => `<div class="bi-vlist">${rows.join("")}</div>`;

export function adblockStatusHtml(st, esc = defaultEsc) {
  const on = Boolean(st?.enabled);
  const rules = Number(st?.ruleCount) || 0;
  const blocked = Number(st?.blockedCount) || 0;
  const allowed = Number(st?.allowlistCount) || 0;
  return `${tag(on ? "On" : "Off", on, esc)} ${esc(rules)} active rule${rules === 1 ? "" : "s"} · ${esc(blocked)} blocked · ${esc(allowed)} allowed site${allowed === 1 ? "" : "s"}`;
}

const COMPANION_URL_RE = /^http:\/\/(\d{1,3}(\.\d{1,3}){3}|localhost|\[[0-9a-f:]+\]):\d{1,5}\/$/i;
const safeCompanionUrl = (u) => (typeof u === "string" && COMPANION_URL_RE.test(u) ? u : "");
const clock = (ms) => (Number(ms) > 0 ? new Date(Number(ms)).toLocaleTimeString() : "");

export function remoteStatusHtml(st, esc = defaultEsc) {
  const on = st?.enabled === true;
  const devices = Number(st?.pairedCount ?? st?.deviceCount) || 0;
  const pending = Number(st?.pendingApprovals) || 0;
  const url = on ? safeCompanionUrl(st?.url) : "";
  const pinUntil = on && Number(st?.activePinExpiresAt) > 0 ? ` · pairing PIN active until ${esc(clock(st.activePinExpiresAt))}` : "";
  return `${tag(on ? "On" : "Off", on, esc)} ${on ? `Listening on ${esc(url || "the companion port")} · ` : ""}${esc(devices)} paired device${devices === 1 ? "" : "s"} · ${esc(pending)} pending approval${pending === 1 ? "" : "s"}${pinUntil}`;
}

/** Links straight to the companion port (never /api/v2/remote/companion, which needs the desktop token). */
export function remoteUrlHtml(st, esc = defaultEsc) {
  if (st?.enabled !== true) return "";
  const urls = [safeCompanionUrl(st?.url), ...arr(st?.lanUrls).map(safeCompanionUrl)].filter(Boolean);
  if (!urls.length) return "";
  const links = [...new Set(urls)].map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`).join(" · ");
  return `Open the companion: ${links}`;
}

/** The PIN is shown only from the direct POST response and only while the listener runs. */
export function remotePinHtml(pin, esc = defaultEsc) {
  if (!pin || !/^\d{6}$/.test(String(pin.pin || ""))) return "";
  const until = clock(pin.expiresAt);
  return `<div class="bi-summary" role="status">Pairing PIN <strong>${esc(pin.pin)}</strong>${until ? ` · expires ${esc(until)}` : ""} · works once</div>`;
}

/** Device rows show label / created / permissions / revoked only — never any credential field. */
export function remoteDevicesHtml(devices, esc = defaultEsc) {
  const ds = arr(devices);
  if (!ds.length) return emptyHtml("No paired devices.", esc);
  return list(ds.map((d, i) => {
    const perms = arr(d?.permissions).map((x) => `<span class="bi-tag muted">${esc(x)}</span>`).join(" ");
    const sub = [d?.createdAt ? `paired ${esc(new Date(Number(d.createdAt)).toLocaleString())}` : "", perms].filter(Boolean).join(" · ");
    const acts = d?.revoked ? "" : `<button type="button" class="btn-sm" data-v2o-remote-revoke="${i}">Revoke</button>`;
    return row(`<span class="bi-vsite">${esc(d?.label || "Remote device")}</span> ${d?.revoked ? tag("revoked", false, esc) : tag("active", true, esc)}`, sub, acts, ` data-v2o-remote-device="${i}"`);
  }));
}

/** Plugins are referenced by list index in markup (never by install folder). */
export function pluginsHtml(plugins, esc = defaultEsc) {
  const ps = arr(plugins);
  if (!ps.length) return emptyHtml("No local plugins installed.", esc);
  return list(ps.map((p, i) => {
    const m = p?.manifest && typeof p.manifest === "object" ? p.manifest : {};
    const name = m.name || p?.id || "(unnamed plugin)";
    const status = p?.enabled ? tag("enabled", true, esc) : p?.requiresReapproval ? tag("needs approval", false, esc) : tag("disabled", false, esc);
    const perms = arr(m.permissions).map((x) => `<span class="bi-tag muted">${esc(x)}</span>`).join(" ");
    const sub = [m.version ? `v${esc(m.version)}` : "", m.type ? esc(m.type) : "", perms || "no permissions"].filter(Boolean).join(" · ");
    const acts = p?.enabled
      ? `<button type="button" class="btn-sm" data-v2o-plugin-disable="${i}">Disable</button>`
      : `<button type="button" class="btn-sm" data-v2o-plugin-approve="${i}">Approve &amp; Enable</button>`;
    return row(`<span class="bi-vsite">${esc(name)}</span> ${status}`, sub, acts, ` data-v2o-plugin="${i}"`);
  }));
}

export function workflowsHtml(workflows, esc = defaultEsc) {
  const ws = arr(workflows);
  if (!ws.length) return emptyHtml("No saved workflows yet.", esc);
  return list(ws.map((w) => {
    const steps = arr(w?.steps).length;
    const sub = [`${esc(steps)} step${steps === 1 ? "" : "s"}`, w?.description ? esc(w.description) : ""].filter(Boolean).join(" · ");
    return row(`<span class="bi-vsite">${esc(w?.name || "(unnamed workflow)")}</span>`, sub);
  }));
}

/** Account rows show provider/label/active only — never the config folder. */
export function accountsHtml(accounts, esc = defaultEsc) {
  const as = arr(accounts);
  if (!as.length) return emptyHtml("No pooled accounts or machines configured.", esc);
  return list(as.map((a) => row(
    `<span class="bi-vsite">${esc(a?.label || a?.provider || "(account)")}</span> ${a?.active ? tag("active", true, esc) : tag("standby", false, esc)}`,
    esc(a?.provider || ""),
  )));
}

export function cliWatcherHtml(res, esc = defaultEsc) {
  const auto = res?.autoUpdateEnabled === true;
  const head = `<div class="desc" style="margin:0 0 6px">CLI auto-update ${tag(auto ? "On" : "Off", auto, esc)}</div>`;
  const clis = res?.clis && typeof res.clis === "object" ? Object.entries(res.clis) : [];
  if (!clis.length) return head + emptyHtml("No watched CLIs detected.", esc);
  return head + list(clis.map(([id, c]) => {
    const sub = [
      c?.version ? `installed ${esc(c.version)}` : "not detected",
      c?.pinnedVersion ? `pinned ${esc(c.pinnedVersion)}` : "",
      c?.updateAvailable && c?.latestVersion ? `update ${esc(c.latestVersion)} available` : "",
    ].filter(Boolean).join(" · ");
    return row(`<span class="bi-vsite">${esc(c?.label || id)}</span>`, sub);
  }));
}

/** Peer rows show label/project/status only — never the token hash. */
export function peersHtml(peers, esc = defaultEsc) {
  const ps = arr(peers);
  if (!ps.length) return emptyHtml("No peers connected. Peer sync is off until you invite someone to a project.", esc);
  return list(ps.map((p) => {
    const sub = [p?.projectId ? `project ${esc(p.projectId)}` : "", p?.lastSeenAt ? `last seen ${esc(p.lastSeenAt)}` : "never seen"].filter(Boolean).join(" · ");
    return row(`<span class="bi-vsite">${esc(p?.peerLabel || "(peer)")}</span> ${p?.revoked ? tag("revoked", false, esc) : tag("active", true, esc)}`, sub);
  }));
}

export function wireV2OptionsPanel(container, { api = defaultApi, toast = defaultToast, esc = defaultEsc } = {}) {
  if (!container) return null;
  const q = (sel) => container.querySelector(sel);
  const put = (sel, html) => { const el = q(sel); if (el) el.innerHTML = html; };
  let plugins = [];
  let busy = false;

  async function guarded(fn) {
    if (busy) return;
    busy = true;
    try { await fn(); } finally { busy = false; }
  }

  const adToggle = q("[data-v2o-adblock-toggle]");
  const setAdblock = (st) => {
    if (adToggle) { adToggle.checked = Boolean(st?.enabled); adToggle.disabled = false; }
    put("[data-v2o-adblock-out]", adblockStatusHtml(st, esc));
  };

  async function loadAdblock() {
    try { setAdblock(await api(V2_OPTIONS_ROUTES.adblockStatus)); } catch (err) { put("[data-v2o-adblock-out]", errorHtml("ad blocker status", err, esc)); }
  }
  // ---- Remote Companion (listener lifecycle, PIN, devices)
  let remote = { status: null, devices: [], pin: null };
  const remoteToggle = q("[data-v2o-remote-toggle]");
  const remotePinBtn = q("[data-v2o-remote-pin]");
  const remoteLan = q("[data-v2o-remote-lan]");
  function renderRemote() {
    const st = remote.status;
    const on = st?.enabled === true;
    if (!on || !(Number(st?.activePinExpiresAt) > 0)) remote.pin = null; // stopped, used or expired -> clear it
    if (remoteToggle) { remoteToggle.disabled = !st; remoteToggle.textContent = on ? "Stop Remote Listener" : "Start Remote Listener"; }
    if (remotePinBtn) remotePinBtn.disabled = !on;
    if (remoteLan) { remoteLan.disabled = on; if (on) remoteLan.checked = st?.lan === true; }
    if (st) put("[data-v2o-remote-out]", remoteStatusHtml(st, esc));
    put("[data-v2o-remote-url-out]", remoteUrlHtml(st, esc));
    put("[data-v2o-remote-pin-out]", remotePinHtml(remote.pin, esc));
    put("[data-v2o-remote-devices-out]", remoteDevicesHtml(remote.devices, esc));
  }
  async function loadRemote() {
    try { remote.status = await api(V2_OPTIONS_ROUTES.remoteStatus); } catch (err) {
      remote.status = null;
      put("[data-v2o-remote-out]", errorHtml("remote status", err, esc));
    }
    try {
      remote.devices = arr((await api(V2_OPTIONS_ROUTES.remoteDevices))?.devices).map((d) => ({
        id: d?.id, label: d?.label, createdAt: d?.createdAt, permissions: arr(d?.permissions), revoked: d?.revoked === true,
      })); // allowlist fields: nothing credential-like is ever held, even if a server bug sent it
    } catch { remote.devices = []; }
    renderRemote();
  }
  async function loadPlugins() {
    try {
      const res = await api(V2_OPTIONS_ROUTES.plugins);
      plugins = arr(res?.plugins);
      put("[data-v2o-plugins-out]", pluginsHtml(plugins, esc));
    } catch (err) { plugins = []; put("[data-v2o-plugins-out]", errorHtml("plugins", err, esc)); }
  }
  async function loadWorkflows() {
    try { put("[data-v2o-workflows-out]", workflowsHtml((await api(V2_OPTIONS_ROUTES.workflows))?.workflows, esc)); } catch (err) { put("[data-v2o-workflows-out]", errorHtml("workflows", err, esc)); }
  }
  async function loadAccounts() {
    try { put("[data-v2o-accounts-out]", accountsHtml((await api(V2_OPTIONS_ROUTES.accounts))?.accounts, esc)); } catch (err) { put("[data-v2o-accounts-out]", errorHtml("accounts", err, esc)); }
  }
  async function loadCli() {
    try { put("[data-v2o-cli-out]", cliWatcherHtml(await api(V2_OPTIONS_ROUTES.cliWatcher), esc)); } catch (err) { put("[data-v2o-cli-out]", errorHtml("CLI watcher status", err, esc)); }
  }
  async function loadPeers() {
    try { put("[data-v2o-peers-out]", peersHtml((await api(V2_OPTIONS_ROUTES.peers))?.peers, esc)); } catch (err) { put("[data-v2o-peers-out]", errorHtml("peers", err, esc)); }
  }

  if (adToggle) adToggle.onchange = () => guarded(async () => {
    const enabled = Boolean(adToggle.checked);
    try {
      setAdblock(await api(V2_OPTIONS_ROUTES.adblockToggle, { enabled }));
      toast(enabled ? "Ad & tracker blocker on" : "Ad & tracker blocker off", { ms: 2000 });
    } catch (err) {
      adToggle.checked = !enabled;
      put("[data-v2o-adblock-out]", errorHtml("ad blocker status", err, esc));
      toast("Ad blocker toggle failed", { error: true });
    }
  });

  if (remoteToggle) remoteToggle.onclick = () => guarded(async () => {
    const stopping = remote.status?.enabled === true;
    try {
      if (stopping) await api(V2_OPTIONS_ROUTES.remoteStop, {});
      else await api(V2_OPTIONS_ROUTES.remoteStart, { lan: Boolean(remoteLan?.checked) });
      remote.pin = null;
      toast(stopping ? "Remote listener stopped" : "Remote listener started", { ms: 2000 });
    } catch (err) {
      toast(`Remote listener ${stopping ? "stop" : "start"} failed: ${errText(err)}`, { error: true });
    }
    await loadRemote();
  });
  if (remotePinBtn) remotePinBtn.onclick = () => guarded(async () => {
    try {
      const r = await api(V2_OPTIONS_ROUTES.remotePin, {});
      await loadRemote();
      remote.pin = r && /^\d{6}$/.test(String(r.pin || "")) ? { pin: String(r.pin), expiresAt: Number(r.expiresAt) || 0 } : null;
      renderRemote();
    } catch (err) {
      toast(`Could not generate a PIN: ${errText(err)}`, { error: true });
    }
  });
  const remoteDevicesOut = q("[data-v2o-remote-devices-out]");
  if (remoteDevicesOut) remoteDevicesOut.onclick = (e) => {
    const btn = e?.target?.closest?.("[data-v2o-remote-revoke]");
    if (!btn) return;
    const d = remote.devices[Number(btn.getAttribute?.("data-v2o-remote-revoke"))];
    if (!d?.id || d.revoked) return;
    return guarded(async () => {
      try {
        await api(V2_OPTIONS_ROUTES.remoteRevoke, { deviceId: String(d.id) });
        toast("Device revoked", { ms: 2000 });
      } catch (err) {
        toast(`Revoke failed: ${errText(err)}`, { error: true });
      }
      await loadRemote();
    });
  };

  const wfRefresh = q("[data-v2o-workflows-refresh]");
  if (wfRefresh) wfRefresh.onclick = () => loadWorkflows();

  // Delegated: one handler for every plugin Approve / Disable button (referenced by index).
  const pluginsOut = q("[data-v2o-plugins-out]");
  if (pluginsOut) pluginsOut.onclick = (e) => {
    const t = e?.target;
    const approveBtn = t?.closest?.("[data-v2o-plugin-approve]");
    const disableBtn = t?.closest?.("[data-v2o-plugin-disable]");
    const btn = approveBtn || disableBtn;
    if (!btn) return;
    const idx = Number(btn.getAttribute?.(approveBtn ? "data-v2o-plugin-approve" : "data-v2o-plugin-disable"));
    const p = plugins[idx];
    if (!p?.id) return;
    return guarded(async () => {
      const base = `${V2_OPTIONS_ROUTES.plugins}/${encodeURIComponent(p.id)}`;
      try {
        if (approveBtn) await api(`${base}/approve`, { approvedPermissions: arr(p?.manifest?.permissions).map(String) });
        else await api(`${base}/disable`, {});
        toast(approveBtn ? "Plugin approved and enabled" : "Plugin disabled", { ms: 2000 });
      } catch (err) {
        toast(`Plugin update failed: ${errText(err)}`, { error: true });
      }
      await loadPlugins();
    });
  };

  const refresh = () => Promise.all([loadAdblock(), loadRemote(), loadPlugins(), loadWorkflows(), loadAccounts(), loadCli(), loadPeers()]);
  const ready = refresh();
  return { ready, refresh, plugins: () => plugins.slice(), remote: () => ({ ...remote, devices: remote.devices.slice() }) };
}

/** Options › General › Backup & Sync › v2.0 Tools mount (self-contained, like the Backup & Sync panel). */
export function mountV2OptionsPanel(container, deps = {}) {
  if (!container) return null;
  container.innerHTML = v2OptionsCardHtml();
  return wireV2OptionsPanel(container, deps);
}
