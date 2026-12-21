// v2.1.0: Modular Options cards mounted in their proper Settings categories:
//   ai_head   -> Appearance › AI Head
//   adblock   -> General › Browser & Ad Blocker
//   remote    -> General › Remote Companion
//   plugins   -> AI Models & Routing › Extensions & Plugins
//   workflows -> AI Models & Routing › Saved Workflows
//   accounts  -> AI Models & Routing › CLI Paths & Accounts
//   peers     -> General › Backup, Sync & Peers
// Reuses the Style 2 Grouped Minimalist Card grammar (set-sec / opt-card / opt-card-pad / field / bi-* helpers).
// Privacy: only metadata is rendered. Account config folders, peer token hashes, plugin install folders and any
// token/password fields are never rendered, logged or persisted. Every dynamic string goes through esc().
import { api as defaultApi, esc as defaultEsc, toast as defaultToast } from "./api.js";
import { HEAD_PALETTES, HEAD_MATERIALS } from "./honeycomb_head.js";

export const V2_OPTIONS_ROUTES = Object.freeze({
  adblockStatus: "/api/v2/adblock/status",
  adblockToggle: "/api/v2/adblock/toggle",
  adblockCosmetic: "/api/v2/adblock/cosmetic",
  adblockRules: "/api/v2/adblock/rules",
  adblockCount: "/api/v2/adblock/count",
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
  settings: "/api/settings",
});

export const V2_CARD_KEYS = Object.freeze(["ai_head", "adblock", "remote", "plugins", "workflows", "accounts", "peers"]);
export const AI_HEAD_EVENT = "hmd-ai-head-change";
export const AI_HEAD_MODE_OPTIONS = Object.freeze([
  Object.freeze(["off", "Off"]),
  Object.freeze(["2d", "Lightweight 2D (3D-rendered)"]),
  Object.freeze(["3d", "Full 3D"]),
]);
// v2.0.0 Phase 5C: four signature presets first, legacy looks kept, then "custom" (own dot / gap-glow colours).
export const AI_HEAD_PALETTE_OPTIONS = Object.freeze([
  ...Object.entries(HEAD_PALETTES).map(([k, p]) => Object.freeze([k, p.label])),
  Object.freeze(["custom", "Custom"]),
]);
export const AI_HEAD_MATERIAL_OPTIONS = Object.freeze(
  Object.entries(HEAD_MATERIALS).map(([k, m]) => Object.freeze([k, m.label])),
);
const AI_HEAD_DEFAULTS = Object.freeze({
  aiHeadMode: "off", aiHeadPalette: "obsidianGold", aiHeadMaterial: "brushedMetal",
  aiHeadPrimaryColor: "", aiHeadSecondaryColor: "", aiHeadDotColor: "", aiHeadGlowColor: "",
  aiHeadGlowIntensity: 80, aiHeadBreathingWave: true,
});
const AI_HEAD_KEYS = Object.freeze(Object.keys(AI_HEAD_DEFAULTS));
const pick = (v, opts, dflt) => (opts.some(([k]) => k === v) ? v : dflt);
const HEX = /^#[0-9a-f]{6}$/i;
const cleanHex = (v) => (typeof v === "string" && HEX.test(v.trim()) ? v.trim().toLowerCase() : "");
/** Preset default colours for the four pickers ("custom" / unknown -> the default preset's colours). */
export function aiHeadPresetColors(palette) {
  const p = HEAD_PALETTES[palette] || HEAD_PALETTES[AI_HEAD_DEFAULTS.aiHeadPalette];
  return { primary: p.primary, secondary: p.secondary, dot: p.dot, glow: p.glow };
}
/** Clean AI head settings from any settings-like object (unknown values -> defaults; intensity clamped 0..100). */
export function normalizeAiHeadChoice(src) {
  const amt = Number(src?.aiHeadGlowIntensity);
  return {
    aiHeadMode: pick(src?.aiHeadMode, AI_HEAD_MODE_OPTIONS, AI_HEAD_DEFAULTS.aiHeadMode),
    aiHeadPalette: pick(src?.aiHeadPalette, AI_HEAD_PALETTE_OPTIONS, AI_HEAD_DEFAULTS.aiHeadPalette),
    aiHeadMaterial: pick(src?.aiHeadMaterial, AI_HEAD_MATERIAL_OPTIONS, AI_HEAD_DEFAULTS.aiHeadMaterial),
    aiHeadPrimaryColor: cleanHex(src?.aiHeadPrimaryColor),
    aiHeadSecondaryColor: cleanHex(src?.aiHeadSecondaryColor),
    aiHeadDotColor: cleanHex(src?.aiHeadDotColor),
    aiHeadGlowColor: cleanHex(src?.aiHeadGlowColor),
    aiHeadGlowIntensity: src?.aiHeadGlowIntensity != null && src?.aiHeadGlowIntensity !== "" && Number.isFinite(amt) ? Math.round(Math.max(0, Math.min(100, amt))) : AI_HEAD_DEFAULTS.aiHeadGlowIntensity,
    aiHeadBreathingWave: typeof src?.aiHeadBreathingWave === "boolean" ? src.aiHeadBreathingWave : AI_HEAD_DEFAULTS.aiHeadBreathingWave,
  };
}
const optionTags = (opts) => opts.map(([v, label]) => `<option value="${v}">${label}</option>`).join("");

const CARD_BUILDERS = Object.freeze({
  ai_head: () => `
    <div class="set-sec" data-v2o-root data-v2o-card="ai_head">
      <h3>AI Head</h3>
      <div class="opt-card opt-card-pad">
        <div class="field"><label>Mode <select data-v2o-aihead-mode aria-label="AI head mode">${optionTags(AI_HEAD_MODE_OPTIONS)}</select></label></div>
        <div data-v2-head-on-row>
          <div class="field"><label>Theme preset <select data-v2o-aihead-palette aria-label="AI head theme preset">${optionTags(AI_HEAD_PALETTE_OPTIONS)}</select></label></div>
        </div>
        <div data-v2-head-3d-row>
          <div class="field"><label>Shape material <select data-v2-head-material aria-label="AI head shape material">${optionTags(AI_HEAD_MATERIAL_OPTIONS)}</select></label></div>
        </div>
        <div data-v2-head-colors-row class="bi-opts" style="display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;margin:6px 0 0">
          <label class="bi-chk">Big shape color <input type="color" data-v2-head-primary aria-label="AI head big shape color" value="#26252c"></label>
          <label class="bi-chk">Medium shape color <input type="color" data-v2-head-secondary aria-label="AI head medium shape color" value="#3b3532"></label>
          <label class="bi-chk">Center cubes color <input type="color" data-v2-head-dot aria-label="AI head center cubes color" value="#ffb82e"></label>
          <label class="bi-chk">Crack glow color <input type="color" data-v2-head-glow aria-label="AI head crack glow color" value="#ff8f1a"></label>
        </div>
        <div data-v2-head-motion-row class="bi-opts" style="display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;margin:6px 0 0">
          <label class="bi-chk">Glow intensity <input type="range" min="0" max="100" step="1" data-v2-head-glow-amt aria-label="AI head glow intensity" value="80"></label>
          <label class="bi-chk"><input type="checkbox" data-v2-head-wave checked> Breathing wave animation</label>
        </div>
        <p class="desc" style="margin:6px 0 0">Solid 3D honeycomb head behind your chat with glowing cracks, soft breathing motion, and lip-sync when Queen Bee replies. Lightweight 2D uses almost no graphics power; Full 3D renders the live solid 3D shape.</p>
        <div class="desc" style="margin:6px 0 0" data-v2o-aihead-out></div>
      </div>
    </div>`,

  adblock: () => `
    <div class="set-sec" data-v2o-card="adblock">
      <h3>Ad &amp; Tracker Blocker</h3>
      <div class="opt-card opt-card-pad">
        <div class="bi-opts">
          <label class="bi-chk"><input type="checkbox" data-v2o-adblock-toggle> Block ads &amp; trackers in Browser tabs</label>
          <label class="bi-chk"><input type="checkbox" data-v2o-adblock-cosmetic checked> Hide leftover ad boxes (cosmetic rules)</label>
        </div>
        <div class="desc" style="margin:8px 0 0" data-v2o-adblock-out>Loading…</div>
        <div class="desc" style="margin:4px 0 0" data-v2o-adblock-live aria-live="polite"></div>
        <details class="v2o-adblock-rules" style="margin:8px 0 0">
          <summary>Custom filter rules</summary>
          <textarea data-v2o-adblock-rules rows="6" spellcheck="false" aria-label="Custom ad-block filter rules" placeholder="||ads.example.com^&#10;##.sponsored-banner" style="width:100%;box-sizing:border-box;margin:6px 0 0;font-family:var(--mono);font-size:11.5px;resize:vertical"></textarea>
          <div class="bi-opts" style="margin:6px 0 0">
            <button type="button" class="btn-sm" data-v2o-adblock-save>Apply rules</button>
            <label class="btn-sm" style="cursor:pointer">Import list (.txt)…<input type="file" accept=".txt,text/plain" data-v2o-adblock-import hidden></label>
          </div>
          <div class="desc" style="margin:4px 0 0" data-v2o-adblock-rules-out>One rule per line: <code>||ads.example.com^</code> blocks that domain, <code>##.sponsored-banner</code> hides matching boxes. EasyList / AdGuard domain and generic cosmetic lines are accepted (up to 5,000 domains); exceptions, scriptlets and site-specific cosmetic rules are skipped.</div>
        </details>
        <p class="desc" style="margin:6px 0 0">What it covers: requests to known ad &amp; tracker domains are refused before they load, and cosmetic rules hide the empty ad boxes left behind. It does not rewrite page scripts or remove ads a site serves from its own domain (such as YouTube video ads). Use ••• › Allow ads on this site in the Browser for any site that breaks. Local pages on this computer are always exempt, so local previews never break.</p>
      </div>
    </div>`,

  remote: () => `
    <div class="set-sec" data-v2o-card="remote">
      <h3>Remote Companion</h3>
      <div class="opt-card opt-card-pad">
        <div data-v2o-remote-out class="desc" style="margin:0">Loading…</div>
        <div class="bi-opts" style="margin-top:8px">
          <label class="bi-chk"><input type="checkbox" data-v2o-remote-lan> Allow Wi-Fi access (phone on same network)</label>
        </div>
        <div class="bi-opts" style="margin-top:8px">
          <button type="button" class="btn-sm" data-v2o-remote-toggle disabled>Start Remote Listener</button>
          <button type="button" class="btn-sm" data-v2o-remote-pin disabled title="Start the remote listener first">Generate 6-digit PIN</button>
        </div>
        <div data-v2o-remote-url-out class="desc" style="margin:8px 0 0"></div>
        <div data-v2o-remote-pin-out></div>
        <div data-v2o-remote-devices-out style="margin-top:8px"></div>
        <p class="desc" style="margin:8px 0 0">Remote access is off by default. Unless you allow Wi-Fi access, only this computer can connect. Paired devices can only request actions — every remote command requires your approval here.</p>
      </div>
    </div>`,

  plugins: () => `
    <div class="set-sec" data-v2o-card="plugins">
      <h3>Local Plugins</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Plugins install from local folders only and run sandboxed — they never get access to your saved passwords or raw app data.</p>
        <div data-v2o-plugins-out>Loading…</div>
      </div>
    </div>`,

  workflows: () => `
    <div class="set-sec" data-v2o-card="workflows">
      <h3>Saved Workflows</h3>
      <div class="opt-card opt-card-pad">
        <div class="bi-opts" style="margin-bottom:8px">
          <button type="button" class="btn-sm" data-v2o-workflows-refresh>Refresh</button>
        </div>
        <div data-v2o-workflows-out>Loading…</div>
      </div>
    </div>`,

  accounts: () => `
    <div class="set-sec" data-v2o-card="accounts">
      <h3>Account Pool &amp; Extra CLIs</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Combined usage across your extra accounts is read-only — sign-in tokens are never read or shown here.</p>
        <div data-v2o-accounts-out>Loading…</div>
        <div data-v2o-cli-out style="margin-top:10px">Loading…</div>
      </div>
    </div>`,

  peers: () => `
    <div class="set-sec" data-v2o-card="peers">
      <h3>Peer Collaboration</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Project sharing only syncs the task board and workers — never your chats, settings, or saved passwords.</p>
        <div data-v2o-peers-out>Loading…</div>
      </div>
    </div>`,
});

export function v2OptionsCardHtml(cards = null) {
  const list = Array.isArray(cards) && cards.length ? cards.filter((k) => k in CARD_BUILDERS) : V2_CARD_KEYS;
  return list.map((k) => CARD_BUILDERS[k]()).join("\n");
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

/** v2.3: honest per-layer coverage + the live native counter (Rust `browser_native_adblock_stats`). */
export function adblockCoverageHtml(st, live = null, esc = defaultEsc) {
  const parts = [];
  const n = (v) => Number(v) || 0;
  if (live && typeof live === "object") {
    parts.push(`${esc(n(live.blocked))} request${n(live.blocked) === 1 ? "" : "s"} blocked this session`);
    parts.push(`${esc(n(live.scopedPatterns) / 2)} domain${n(live.scopedPatterns) === 2 ? "" : "s"} filtered natively (cap ${esc(n(live.maxScopedPatterns) / 2 || 125)})`);
    if (n(live.overflowPatterns)) parts.push(`${esc(n(live.overflowPatterns) / 2)} more via the page network blocker`);
    if (live.cosmeticEnabled !== false) parts.push(`${esc(n(live.cosmeticSelectors))} cosmetic rule${n(live.cosmeticSelectors) === 1 ? "" : "s"}`);
  } else if (st && typeof st === "object") {
    if ("scopedDomainCount" in st) parts.push(`${esc(n(st.scopedDomainCount))} domains filtered natively`);
    if (n(st.overflowDomainCount)) parts.push(`${esc(n(st.overflowDomainCount))} more via the page network blocker`);
    if (st.cosmeticEnabled !== false && "cosmeticCount" in st) parts.push(`${esc(n(st.cosmeticCount))} cosmetic rules`);
  }
  return parts.join(" · ");
}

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

/** v2.3: the main window's native IPC (null in a plain browser tab / tests). */
const defaultNativeInvoke = () => {
  const ipc = globalThis.window?.__TAURI_INTERNALS__;
  return ipc && typeof ipc.invoke === "function" ? (cmd, args = {}) => ipc.invoke(cmd, args) : null;
};
/** Fired on the window whenever an ad-block setting changes, so the Browser re-pushes its native config at once. */
export const ADBLOCK_CHANGED_EVENT = "hmd-adblock-changed";
export const ADBLOCK_LIVE_MS = 2000;

export function wireV2OptionsPanel(container, { api = defaultApi, toast = defaultToast, esc = defaultEsc, aiHead = null, onAiHeadChange = null, eventTarget = globalThis, nativeInvoke = defaultNativeInvoke() } = {}) {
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

  // ---- Interactive 3D AI Head: current values come from the live app (no extra request); saves are instant + live
  const headMode = q("[data-v2o-aihead-mode]");
  const headPalette = q("[data-v2o-aihead-palette]");
  const headMaterial = q("[data-v2-head-material]");
  const headPrimary = q("[data-v2-head-primary]");
  const headSecondary = q("[data-v2-head-secondary]");
  const headDot = q("[data-v2-head-dot]");
  const headGlow = q("[data-v2-head-glow]");
  const headAmt = q("[data-v2-head-glow-amt]");
  const headWave = q("[data-v2-head-wave]");
  const headOnRow = q("[data-v2-head-on-row]");
  const head3dRow = q("[data-v2-head-3d-row]");
  const headColorsRow = q("[data-v2-head-colors-row]");
  const headMotionRow = q("[data-v2-head-motion-row]");
  let headChoice = normalizeAiHeadChoice(typeof aiHead === "function" ? aiHead() : (aiHead || eventTarget?.hmdAiHeadSettings));
  const renderHead = () => {
    const off = headChoice.aiHeadMode === "off";
    const is3d = headChoice.aiHeadMode === "3d";
    const preset = aiHeadPresetColors(headChoice.aiHeadPalette);
    if (headMode) headMode.value = headChoice.aiHeadMode;
    if (headOnRow) headOnRow.hidden = off;
    if (head3dRow) head3dRow.hidden = !is3d;
    if (headColorsRow) headColorsRow.hidden = !is3d;
    if (headMotionRow) headMotionRow.hidden = off;
    if (headPalette) { headPalette.value = headChoice.aiHeadPalette; headPalette.disabled = off; }
    if (headMaterial) { headMaterial.value = headChoice.aiHeadMaterial; headMaterial.disabled = !is3d; }
    if (headPrimary) { headPrimary.value = headChoice.aiHeadPrimaryColor || preset.primary; headPrimary.disabled = !is3d; }
    if (headSecondary) { headSecondary.value = headChoice.aiHeadSecondaryColor || preset.secondary; headSecondary.disabled = !is3d; }
    if (headDot) { headDot.value = headChoice.aiHeadDotColor || preset.dot; headDot.disabled = !is3d; }
    if (headGlow) { headGlow.value = headChoice.aiHeadGlowColor || preset.glow; headGlow.disabled = !is3d; }
    if (headAmt) { headAmt.value = String(headChoice.aiHeadGlowIntensity); headAmt.disabled = off; }
    if (headWave) { headWave.checked = headChoice.aiHeadBreathingWave; headWave.disabled = off; }
  };
  renderHead();
  /** Read the controls. A preset change resets the pickers to that preset's colours; touching any picker switches to Custom. */
  function readHead(changed) {
    let palette = headPalette?.value ?? headChoice.aiHeadPalette;
    let primary = cleanHex(headPrimary?.value); let secondary = cleanHex(headSecondary?.value);
    let dot = cleanHex(headDot?.value); let glow = cleanHex(headGlow?.value);
    if (changed === "palette") {
      if (palette !== "custom") { primary = ""; secondary = ""; dot = ""; glow = ""; } // "" = follow the preset's own colours
    } else if (changed === "color") {
      palette = "custom";
    } else if (palette !== "custom") {
      primary = headChoice.aiHeadPrimaryColor; secondary = headChoice.aiHeadSecondaryColor;
      dot = headChoice.aiHeadDotColor; glow = headChoice.aiHeadGlowColor;
    }
    return normalizeAiHeadChoice({
      aiHeadMode: headMode?.value ?? headChoice.aiHeadMode,
      aiHeadPalette: palette,
      aiHeadMaterial: headMaterial?.value ?? headChoice.aiHeadMaterial,
      aiHeadPrimaryColor: primary,
      aiHeadSecondaryColor: secondary,
      aiHeadDotColor: dot,
      aiHeadGlowColor: glow,
      aiHeadGlowIntensity: headAmt ? Number(headAmt.value) : headChoice.aiHeadGlowIntensity,
      aiHeadBreathingWave: headWave ? Boolean(headWave.checked) : headChoice.aiHeadBreathingWave,
    });
  }
  async function saveHead(changed = null) {
    const next = readHead(changed);
    const prev = headChoice;
    headChoice = next; renderHead();
    try {
      const saved = await api(V2_OPTIONS_ROUTES.settings, { ...next });
      if (saved && typeof saved === "object" && AI_HEAD_KEYS.some((k) => k in saved)) headChoice = normalizeAiHeadChoice({ ...next, ...saved });
      renderHead();
      put("[data-v2o-aihead-out]", "");
      try { onAiHeadChange?.({ ...headChoice }); } catch { /* a listener bug never breaks Options */ }
      try {
        if (typeof eventTarget?.dispatchEvent === "function" && typeof CustomEvent === "function") eventTarget.dispatchEvent(new CustomEvent(AI_HEAD_EVENT, { detail: { ...headChoice } }));
      } catch { /* no window (tests / headless) */ }
    } catch (err) {
      headChoice = prev; renderHead();
      put("[data-v2o-aihead-out]", `<div class="bi-summary" role="alert">Could not save the AI head setting: ${esc(errText(err))}</div>`);
      toast(`AI head not saved: ${errText(err)}`, { error: true });
    }
  }
  if (headMode) headMode.onchange = () => { saveHead("mode"); };
  if (headPalette) headPalette.onchange = () => { saveHead("palette"); };
  if (headMaterial) headMaterial.onchange = () => { saveHead("material"); };
  if (headPrimary) headPrimary.onchange = () => { saveHead("color"); };
  if (headSecondary) headSecondary.onchange = () => { saveHead("color"); };
  if (headDot) headDot.onchange = () => { saveHead("color"); };
  if (headGlow) headGlow.onchange = () => { saveHead("color"); };
  if (headAmt) headAmt.onchange = () => { saveHead("amount"); };
  if (headWave) headWave.onchange = () => { saveHead("wave"); };

  const adToggle = q("[data-v2o-adblock-toggle]");
  const adCosmetic = q("[data-v2o-adblock-cosmetic]");
  const adRules = q("[data-v2o-adblock-rules]");
  const adSave = q("[data-v2o-adblock-save]");
  const adImport = q("[data-v2o-adblock-import]");
  let adStatus = null; let adLive = null; let adLiveTimer = 0; let adLastBlocked = null;
  const adChanged = () => {
    try {
      if (typeof eventTarget?.dispatchEvent === "function" && typeof CustomEvent === "function") eventTarget.dispatchEvent(new CustomEvent(ADBLOCK_CHANGED_EVENT));
    } catch { /* no window (tests / headless) */ }
  };
  const renderLive = () => put("[data-v2o-adblock-live]", adblockCoverageHtml(adStatus, adLive, esc));
  const setAdblock = (st) => {
    adStatus = st && typeof st === "object" ? st : null;
    if (adToggle) { adToggle.checked = Boolean(st?.enabled); adToggle.disabled = false; }
    if (adCosmetic && typeof st?.cosmeticEnabled === "boolean") adCosmetic.checked = st.cosmeticEnabled;
    put("[data-v2o-adblock-out]", adblockStatusHtml(st, esc));
    renderLive();
  };
  // Live counter straight from Rust while this card is on screen; the delta is folded into the saved total.
  async function pollLive() {
    adLiveTimer = 0;
    if (!nativeInvoke || container.isConnected === false) return;
    try {
      const live = await nativeInvoke("browser_native_adblock_stats");
      if (live && typeof live === "object") {
        const blocked = Number(live.blocked) || 0;
        if (adLastBlocked != null && blocked > adLastBlocked) api(V2_OPTIONS_ROUTES.adblockCount, { blocked: blocked - adLastBlocked }).then((st) => setAdblock(st)).catch(() => {});
        adLastBlocked = blocked;
        adLive = live; renderLive();
      }
    } catch { adLive = null; }
    if (container.isConnected !== false) adLiveTimer = setTimeout(pollLive, ADBLOCK_LIVE_MS);
  }

  async function loadAdblock() {
    try { setAdblock(await api(V2_OPTIONS_ROUTES.adblockStatus)); } catch (err) { put("[data-v2o-adblock-out]", errorHtml("ad blocker status", err, esc)); }
    if (nativeInvoke && !adLiveTimer) pollLive();
  }
  // The saved custom rules load only when the user opens that section (zero extra requests on every Options open).
  let rulesLoaded = false;
  const rulesBox = q(".v2o-adblock-rules");
  if (rulesBox && adRules && typeof rulesBox.addEventListener === "function") rulesBox.addEventListener("toggle", async () => {
    if (!rulesBox.open || rulesLoaded) return;
    rulesLoaded = true;
    try { const r = await api(V2_OPTIONS_ROUTES.adblockRules); if (typeof r?.text === "string" && !adRules.value) adRules.value = r.text; } catch { rulesLoaded = false; }
  });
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

  if (adCosmetic) adCosmetic.onchange = () => guarded(async () => {
    const enabled = Boolean(adCosmetic.checked);
    try {
      setAdblock(await api(V2_OPTIONS_ROUTES.adblockCosmetic, { enabled }));
      adChanged();
    } catch (err) {
      adCosmetic.checked = !enabled;
      toast(`Cosmetic rules not saved: ${errText(err)}`, { error: true });
    }
  });
  async function saveRules(text) {
    try {
      const st = await api(V2_OPTIONS_ROUTES.adblockRules, { text });
      setAdblock(st);
      const p = st?.parsed || {};
      put("[data-v2o-adblock-rules-out]", `Applied: ${esc(Number(p.domains) || 0)} domain rule${Number(p.domains) === 1 ? "" : "s"}, ${esc(Number(p.cosmetic) || 0)} cosmetic rule${Number(p.cosmetic) === 1 ? "" : "s"}${Number(p.skipped) ? `, ${esc(Number(p.skipped))} unsupported line${Number(p.skipped) === 1 ? "" : "s"} skipped` : ""}.`);
      adChanged();
      toast("Ad-block rules applied", { ms: 1800 });
    } catch (err) {
      put("[data-v2o-adblock-rules-out]", errorHtml("custom rules", err, esc));
      toast(`Rules not saved: ${errText(err)}`, { error: true });
    }
  }
  if (adSave) adSave.onclick = () => guarded(() => saveRules(String(adRules?.value ?? "")));
  if (adImport) adImport.onchange = () => guarded(async () => {
    const file = adImport.files?.[0]; adImport.value = "";
    if (!file) return;
    if (file.size > 512 * 1024) { toast("That list is larger than 512 KB", { error: true }); return; }
    const text = await file.text();
    const merged = [String(adRules?.value ?? "").trim(), text].filter(Boolean).join("\n");
    if (adRules) adRules.value = merged;
    await saveRules(merged);
  });

  if (adToggle) adToggle.onchange = () => guarded(async () => {
    const enabled = Boolean(adToggle.checked);
    try {
      setAdblock(await api(V2_OPTIONS_ROUTES.adblockToggle, { enabled }));
      adChanged();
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

  const refresh = () => {
    const jobs = [];
    if (adToggle || q("[data-v2o-adblock-out]")) jobs.push(loadAdblock());
    if (remoteToggle || q("[data-v2o-remote-out]")) jobs.push(loadRemote());
    if (pluginsOut) jobs.push(loadPlugins());
    if (wfRefresh || q("[data-v2o-workflows-out]")) jobs.push(loadWorkflows());
    if (q("[data-v2o-accounts-out]")) jobs.push(loadAccounts());
    if (q("[data-v2o-cli-out]")) jobs.push(loadCli());
    if (q("[data-v2o-peers-out]")) jobs.push(loadPeers());
    return Promise.all(jobs);
  };
  const ready = refresh();
  return { ready, refresh, plugins: () => plugins.slice(), remote: () => ({ ...remote, devices: remote.devices.slice() }), aiHead: () => ({ ...headChoice }), saveAiHead: saveHead };
}

/** Mount one or more v2.x Options cards cleanly into their matching Settings category container. */
export function mountV2OptionsPanel(container, deps = {}) {
  if (!container) return null;
  container.innerHTML = v2OptionsCardHtml(deps?.cards);
  return wireV2OptionsPanel(container, deps);
}
