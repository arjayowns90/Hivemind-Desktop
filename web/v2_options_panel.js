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
import { api as defaultApi, apiDelete as defaultApiDelete, esc as defaultEsc, toast as defaultToast } from "./api.js";
import { HEAD_PALETTES, HEAD_MATERIALS } from "./honeycomb_head.js";
import { createPluginHost } from "./plugin_sandbox.js"; // v2.4 Wave C2: enabled v2 plugins run in a sandboxed frame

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
  cliConfig: "/api/v2/cli-watcher/config",
  remoteApprovals: "/api/v2/remote/approvals",
  remoteWebPush: "/api/v2/remote/web-push/config",
  peers: "/api/v2/peers",
  settings: "/api/settings",
  // v2.4 Wave C2
  accountsPolicy: "/api/v2/accounts/policy",
  machinesExport: "/api/v2/accounts/machines/export",
  machinesSync: "/api/v2/accounts/machines/sync",
  machines: "/api/v2/accounts/machines",
  extraClis: "/api/v2/extra-clis",
  pluginsInstall: "/api/v2/plugins/install",
  peerSync: "/api/v2/peers/sync",
});
/** v2.4 Wave C2: providers an extra account can be added for (mirrors server/account_pool.mjs ACCOUNT_PROVIDERS). */
export const ACCOUNT_PROVIDER_OPTIONS = Object.freeze([
  ["claude", "Claude Code (Opus / Fable)"], ["codex", "Codex"], ["agy", "Antigravity (Google Claude / Gemini)"],
  ["opencode", "OpenCode"], ["cursor", "Cursor CLI"], ["grok", "Grok Build"],
]);

/** v2.4: fired on the window to open a workflow run's chat thread (web/app.js listens). */
export const OPEN_THREAD_EVENT = "hmd-open-thread";
export const WORKFLOW_POLL_MS = 4000;
export const REMOTE_POLL_MS = 5000;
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
        <div data-v2o-remote-approvals-out style="margin-top:8px"></div>
        <div data-v2o-remote-devices-out style="margin-top:8px"></div>
        <p class="desc" style="margin:8px 0 0">Approve pending bee requests, check live status/diffs, and stop bees from a paired phone on your LAN. Remote access is off by default; unless you allow Wi-Fi access, only this computer can connect. Every request a phone approves is the exact same card you see here, and Approve / Deny on either side resolves it on both.</p>
        <details class="v2o-webpush" style="margin:8px 0 0">
          <summary>Opt-in Web Push (off by default)</summary>
          <div class="bi-opts" style="margin:6px 0 0">
            <label class="bi-chk"><input type="checkbox" data-v2o-push-toggle> Turn on Opt-in Web Push</label>
            <button type="button" class="btn-sm" data-v2o-push-regen>Regenerate VAPID keys</button>
          </div>
          <div class="desc" style="margin:6px 0 0" data-v2o-push-out>Plain LAN mode stays 100% offline: your phone polls this computer every 5 seconds and nothing else is contacted.</div>
          <p class="desc" style="margin:6px 0 0">Web Push is not offline. It needs HTTPS with a certificate your phone trusts, VAPID keys (generated here; the private key never leaves this computer) and outbound calls to your browser vendor's push service (Apple, Google or Mozilla).</p>
        </details>
      </div>
    </div>`,

  plugins: () => `
    <div class="set-sec" data-v2o-card="plugins">
      <h3>Local Plugins</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Plugins install from local folders only and run sandboxed — they never get access to your saved passwords or raw app data.</p>
        <div class="bi-opts" style="margin-bottom:8px">
          <label class="btn-sm" style="cursor:pointer">Install Plugin…<input type="file" data-v2o-plugin-file multiple accept=".json,.html,.htm,.js,.css,.txt,.md" hidden></label>
          <input type="text" data-v2o-plugin-dir aria-label="Plugin folder" placeholder="…or a local plugin folder (contains plugin.json)" style="flex:1;min-width:180px">
          <button type="button" class="btn-sm" data-v2o-plugin-install-dir>Install Folder</button>
        </div>
        <p class="desc" style="margin:0 0 8px">Pick <code>plugin.json</code> together with its entry file (or one bundle <code>{ "manifest", "files" }</code> JSON). Installs go to the <code>plugins-v2</code> folder, start disabled and ask you to approve their permissions.</p>
        <div class="desc" style="margin:0 0 6px" data-v2o-plugin-install-out></div>
        <div data-v2o-plugins-out>Loading…</div>
        <div data-v2o-plugin-frame style="margin-top:8px"></div>
      </div>
    </div>`,

  workflows: () => `
    <div class="set-sec" data-v2o-card="workflows">
      <h3>Saved Workflows</h3>
      <div class="opt-card opt-card-pad">
        <div class="bi-opts" style="margin-bottom:8px">
          <button type="button" class="btn-sm" data-v2o-workflows-new>New Workflow</button>
          <button type="button" class="btn-sm" data-v2o-workflows-refresh>Refresh</button>
        </div>
        <div data-v2o-wf-form hidden style="margin:0 0 10px">
          <div class="field"><label>Name <input type="text" data-v2o-wf-name maxlength="120" aria-label="Workflow name" placeholder="Nightly review"></label></div>
          <div class="field"><label>Description <input type="text" data-v2o-wf-desc maxlength="2000" aria-label="Workflow description" placeholder="What this workflow is for (optional)"></label></div>
          <div class="field"><label>Steps <textarea data-v2o-wf-steps rows="6" spellcheck="false" aria-label="Workflow steps" placeholder="Run the test suite and list any failures&#10;---&#10;Fix the failing tests one by one" style="width:100%;box-sizing:border-box;resize:vertical"></textarea></label></div>
          <p class="desc" style="margin:0 0 6px">One prompt per step; put a line with only <code>---</code> between steps (up to 20). Steps are sent to the run's chat in order and go through Queen Bee like anything you type.</p>
          <div class="bi-opts" style="margin:0 0 6px">
            <label class="bi-chk"><input type="checkbox" data-v2o-wf-sched-on> Run on a schedule</label>
            <select data-v2o-wf-sched-kind aria-label="Schedule type"><option value="interval">Every N minutes</option><option value="daily">Daily at HH:MM</option><option value="cron">Cron expression</option></select>
            <input type="text" data-v2o-wf-sched-value aria-label="Schedule value" placeholder="60 · 09:00 · 0 9 * * 1-5">
          </div>
          <div class="bi-opts">
            <button type="button" class="btn-sm" data-v2o-wf-save>Save Workflow</button>
            <button type="button" class="btn-sm" data-v2o-wf-cancel>Cancel</button>
          </div>
          <div class="desc" style="margin:6px 0 0" data-v2o-wf-form-out></div>
        </div>
        <div data-v2o-workflows-out>Loading…</div>
        <p class="desc" style="margin:8px 0 0">Scheduled workflows run from the same engine as the Scheduled panel and are listed there too.</p>
      </div>
    </div>`,

  accounts: () => `
    <div class="set-sec" data-v2o-card="accounts">
      <h3>Account Pool &amp; Extra CLIs</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Combined usage across your extra accounts is read-only — sign-in tokens are never read or shown here.</p>
        <div class="bi-opts" style="margin-bottom:6px">
          <select data-v2o-acct-provider aria-label="Account provider">${ACCOUNT_PROVIDER_OPTIONS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select>
          <input type="text" data-v2o-acct-label maxlength="40" aria-label="Account label" placeholder="Label (e.g. Work)">
          <input type="text" data-v2o-acct-dir aria-label="Custom config folder" placeholder="Custom config folder (optional)" style="flex:1;min-width:160px">
          <button type="button" class="btn-sm" data-v2o-acct-add>Add Account</button>
        </div>
        <p class="desc" style="margin:0 0 8px">Each account keeps its OWN sign-in folder (left empty, Hivemind creates one). Sign in to the CLI there once. With 2+ accounts for a CLI, bees use your Primary account — or, only if you opt in below, whichever account has the most headroom.</p>
        <div data-v2o-accounts-out>Loading…</div>
        <div data-v2o-acct-policy-out style="margin-top:6px"></div>
        <details class="v2o-machines" style="margin-top:10px">
          <summary>Multi-machine usage pooling</summary>
          <div class="bi-opts" style="margin:6px 0">
            <button type="button" class="btn-sm" data-v2o-machine-export>Export Snapshot</button>
            <button type="button" class="btn-sm" data-v2o-machine-import>Import Machine Snapshot</button>
          </div>
          <textarea data-v2o-machine-json rows="4" spellcheck="false" aria-label="Machine snapshot JSON" placeholder="Paste a snapshot exported from your other Hivemind here, then Import" style="width:100%;box-sizing:border-box;resize:vertical"></textarea>
          <div class="bi-opts" style="margin:6px 0">
            <input type="text" data-v2o-machine-url aria-label="Paired machine URL" placeholder="http://192.168.1.20:PORT (its Remote Companion)">
            <input type="password" data-v2o-machine-token aria-label="Device token" placeholder="Device token from pairing" autocomplete="off">
            <button type="button" class="btn-sm" data-v2o-machine-pull>Pull from Paired Machine</button>
          </div>
          <p class="desc" style="margin:0 0 6px">Snapshots carry usage percentages and active bee counts only — never tokens, paths, chats or settings. Pooling is advisory: it shows combined usage, it never moves work between machines.</p>
          <div data-v2o-machines-out></div>
        </details>
        <div data-v2o-extra-out style="margin-top:10px"></div>
        <div data-v2o-cli-out style="margin-top:10px">Loading…</div>
      </div>
    </div>`,

  peers: () => `
    <div class="set-sec" data-v2o-card="peers">
      <h3>Peer Collaboration</h3>
      <div class="opt-card opt-card-pad">
        <p class="desc" style="margin:0 0 10px">Project sharing only syncs the task board and workers — never your chats, settings, or saved passwords.</p>
        <div data-v2o-peers-out>Loading…</div>
        <details class="v2o-peer-sync" style="margin-top:10px">
          <summary>Peer Sync (shared plans &amp; notes)</summary>
          <p class="desc" style="margin:6px 0">Off by default — nothing listens until you start it. Peers only see plans and notes you explicitly share, and can send back the same; never your vault, settings, database, files or a shell.</p>
          <div class="bi-opts" style="margin:0 0 6px">
            <button type="button" class="btn-sm" data-v2o-peer-toggle>Start Peer Listener</button>
            <label class="bi-chk"><input type="checkbox" data-v2o-peer-lan> Allow other devices on my network (LAN)</label>
            <button type="button" class="btn-sm" data-v2o-peer-invite disabled>Create Invite Code</button>
          </div>
          <div class="desc" style="margin:0 0 6px" data-v2o-peer-status-out></div>
          <div class="bi-opts" style="margin:0 0 6px">
            <input type="text" data-v2o-peer-join-url aria-label="Peer URL" placeholder="http://192.168.1.20:PORT">
            <input type="text" data-v2o-peer-join-code aria-label="Invite code" placeholder="hms_… invite code" autocomplete="off">
            <button type="button" class="btn-sm" data-v2o-peer-join>Join Peer</button>
          </div>
          <div class="bi-opts" style="margin:0 0 6px">
            <button type="button" class="btn-sm" data-v2o-peer-share-plan>Share Active Plan</button>
            <input type="text" data-v2o-peer-note-title maxlength="120" aria-label="Note title" placeholder="Note title">
            <input type="text" data-v2o-peer-note-body aria-label="Note text" placeholder="Note text" style="flex:1;min-width:160px">
            <button type="button" class="btn-sm" data-v2o-peer-share-note>Share Note</button>
          </div>
          <div data-v2o-peer-sync-out></div>
        </details>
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
export function pluginsHtml(plugins, esc = defaultEsc, { confirmUninstall = -1, openIds = [] } = {}) {
  const ps = arr(plugins);
  if (!ps.length) return emptyHtml("No local plugins installed.", esc);
  return list(ps.map((p, i) => {
    const m = p?.manifest && typeof p.manifest === "object" ? p.manifest : {};
    const name = m.name || p?.id || "(unnamed plugin)";
    const status = p?.needsReinstall ? tag("reinstall needed", false, esc) : p?.enabled ? tag("enabled", true, esc) : p?.requiresReapproval ? tag("needs approval", false, esc) : tag("disabled", false, esc);
    const perms = arr(m.permissions).map((x) => `<span class="bi-tag muted">${esc(x)}</span>`).join(" ");
    const sub = [m.version ? `v${esc(m.version)}` : "", m.type ? esc(m.type) : "", perms || "no permissions"].filter(Boolean).join(" · ");
    const open = arr(openIds).includes(p?.id);
    const acts = [
      p?.enabled
        ? `<button type="button" class="btn-sm" data-v2o-plugin-disable="${i}">Disable</button><button type="button" class="btn-sm" data-v2o-plugin-open="${i}">${open ? "Close" : "Open"}</button>`
        : p?.needsReinstall ? "" : `<button type="button" class="btn-sm" data-v2o-plugin-approve="${i}">Approve &amp; Enable</button>`,
      p?.needsReinstall ? "" : `<button type="button" class="btn-sm" data-v2o-plugin-reload="${i}">Reload</button>`,
      `<button type="button" class="btn-sm" data-v2o-plugin-uninstall="${i}">${confirmUninstall === i ? "Confirm uninstall" : "Uninstall"}</button>`,
    ].filter(Boolean).join("");
    return row(`<span class="bi-vsite">${esc(name)}</span> ${status}`, sub, acts, ` data-v2o-plugin="${i}"`);
  }));
}

/**
 * v2.4 Wave C2: turn the picked files into an install body. One `{ manifest, files }` bundle JSON, or plugin.json plus
 * its sibling files (flat names). Throws a readable Error. Pure (takes [{ name, text }]).
 */
export function pluginInstallBody(picked) {
  const fl = arr(picked).filter((f) => f && typeof f.name === "string" && typeof f.text === "string");
  if (!fl.length) throw new Error("Pick plugin.json and its entry file");
  const manifestFile = fl.find((f) => f.name.toLowerCase() === "plugin.json");
  const parse = (f) => { try { return JSON.parse(f.text); } catch { throw new Error(`${f.name} is not valid JSON`); } };
  if (!manifestFile) {
    if (fl.length === 1 && /\.json$/i.test(fl[0].name)) {
      const b = parse(fl[0]);
      if (b && typeof b === "object" && b.manifest && typeof b.manifest === "object") return { manifest: b.manifest, files: b.files && typeof b.files === "object" ? b.files : {} };
    }
    throw new Error("Include plugin.json (or a { manifest, files } bundle)");
  }
  const manifest = parse(manifestFile);
  const files = {};
  for (const f of fl) if (f !== manifestFile) files[f.name] = f.text;
  return { manifest, files };
}

/** v2.4: "Every 60 min" / "Daily 09:00" / "Weekly Mon 09:00" / "Cron 0 9 * * 1-5" for a scheduler.mjs schedule. */
export function workflowScheduleLabel(s) {
  if (!s || typeof s !== "object") return "";
  if (s.kind === "interval") return `every ${Number(s.everyMinutes) || 0} min`;
  if (s.kind === "daily") return `daily ${s.timeHHMM || ""}`.trim();
  if (s.kind === "weekly") return `weekly ${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][Number(s.dayOfWeek)] || ""} ${s.timeHHMM || ""}`.trim();
  if (s.kind === "cron") return `cron ${s.cron || ""}`.trim();
  if (s.kind === "once") return "once";
  return "";
}

/** v2.4: split the New Workflow "Steps" box into step objects (a line with only --- separates steps). */
export function parseWorkflowSteps(text) {
  return String(text ?? "").split(/^[ \t]*-{3,}[ \t]*$/m).map((t) => t.trim()).filter(Boolean).map((prompt, i) => ({ title: `Step ${i + 1}`, prompt }));
}

/** v2.4: the schedule body for the form's kind + value ("60" / "09:00" / "0 9 * * 1-5"); throws a readable Error. */
export function workflowScheduleFromForm(kind, value) {
  const v = String(value ?? "").trim();
  if (kind === "interval") {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 5 || n > 10080) throw new Error("Interval must be 5-10080 whole minutes");
    return { kind: "interval", everyMinutes: n };
  }
  if (kind === "daily") {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error("Daily time must be HH:MM (24h)");
    return { kind: "daily", timeHHMM: v };
  }
  if (kind === "cron") {
    if (v.split(/\s+/).length !== 5) throw new Error("Cron needs five fields: minute hour day month weekday");
    return { kind: "cron", cron: v.replace(/\s+/g, " ") };
  }
  throw new Error("Choose a schedule type");
}

const RUN_TAG = Object.freeze({ running: "running", done: "last run done", failed: "last run failed", cancelled: "last run cancelled" });

export function workflowsHtml(workflows, esc = defaultEsc, { confirmDelete = -1 } = {}) {
  const ws = arr(workflows);
  if (!ws.length) return emptyHtml("No saved workflows yet.", esc);
  return list(ws.map((w, i) => {
    const steps = arr(w?.steps).length;
    const t = w?.scheduledTask && typeof w.scheduledTask === "object" ? w.scheduledTask : null;
    const last = w?.lastRun && typeof w.lastRun === "object" ? w.lastRun : null;
    const when = last ? clock(last.finishedAt || last.startedAt) : "";
    const sub = [
      `${esc(steps)} step${steps === 1 ? "" : "s"}`,
      w?.description ? esc(w.description) : "",
      t ? `${esc(workflowScheduleLabel(t.schedule))}${t.enabled && t.nextRunAt ? ` · next ${esc(clock(t.nextRunAt))}` : t.enabled ? "" : " · paused"}` : "",
      last?.summary && last.status === "failed" ? esc(last.summary) : "",
    ].filter(Boolean).join(" · ");
    const badges = [
      last ? `<span class="bi-tag ${last.status === "failed" ? "muted" : "ok"}" data-v2o-wf-status="${i}">${esc(RUN_TAG[last.status] || last.status)}${when && last.status !== "running" ? ` ${esc(when)}` : ""}</span>` : "",
      t ? tag(t.enabled ? "scheduled" : "schedule paused", t.enabled, esc) : "",
    ].filter(Boolean).join(" ");
    const acts = [
      `<button type="button" class="btn-sm" data-v2o-wf-run="${i}"${last?.status === "running" ? " disabled" : ""}>Run Now</button>`,
      t ? `<button type="button" class="btn-sm" data-v2o-wf-sched="${i}" role="switch" aria-checked="${t.enabled ? "true" : "false"}">Schedule: ${t.enabled ? "On" : "Off"}</button>`
        : `<button type="button" class="btn-sm" data-v2o-wf-sched="${i}" role="switch" aria-checked="false">Schedule…</button>`,
      last?.threadId ? `<button type="button" class="btn-sm" data-v2o-wf-open="${i}">Open chat</button>` : "",
      `<button type="button" class="btn-sm" data-v2o-wf-edit="${i}">Edit</button>`,
      `<button type="button" class="btn-sm" data-v2o-wf-delete="${i}">${confirmDelete === i ? "Confirm delete" : "Delete"}</button>`,
    ].filter(Boolean).join("");
    return row(`<span class="bi-vsite">${esc(w?.name || "(unnamed workflow)")}</span>${badges ? ` ${badges}` : ""}`, sub, acts, ` data-v2o-wf="${i}"`);
  }));
}

/** Account rows show provider/label/active only — never the config folder. Referenced by list index in markup. */
export function accountsHtml(accounts, esc = defaultEsc, { confirmRemove = -1 } = {}) {
  const as = arr(accounts);
  if (!as.length) return emptyHtml("No pooled accounts or machines configured.", esc);
  const now = Date.now();
  return list(as.map((a, i) => {
    const sub = [
      esc(a?.provider || ""),
      Number.isFinite(Number(a?.headroom)) && a?.headroom !== null && a?.headroom !== undefined ? `${esc(Math.round(Number(a.headroom)))}% headroom` : "",
      Number(a?.runs) ? `${esc(Number(a.runs))} run${Number(a.runs) === 1 ? "" : "s"} this session` : "",
      Number(a?.limitedUntil) > now ? `rate-limited until ${esc(clock(a.limitedUntil))}` : "",
    ].filter(Boolean).join(" · ");
    const acts = [
      a?.active ? "" : `<button type="button" class="btn-sm" data-v2o-acct-primary="${i}">Set Primary</button>`,
      `<button type="button" class="btn-sm" data-v2o-acct-remove="${i}">${confirmRemove === i ? "Confirm remove" : "Remove Account"}</button>`,
    ].filter(Boolean).join("");
    return row(`<span class="bi-vsite">${esc(a?.label || a?.provider || "(account)")}</span> ${a?.active ? tag("active · primary", true, esc) : tag("standby", false, esc)}`, sub, acts, ` data-v2o-acct="${i}"`);
  }));
}

/** v2.4 Wave C2: per-provider "most headroom" opt-in — only for CLIs with 2+ accounts; needs the ToS acknowledgement. */
export function accountPolicyHtml(accounts, policy, esc = defaultEsc) {
  const counts = {};
  for (const a of arr(accounts)) if (a?.provider) counts[a.provider] = (counts[a.provider] || 0) + 1;
  const multi = Object.keys(counts).filter((p) => counts[p] >= 2);
  if (!multi.length) return "";
  return multi.map((p) => {
    const pol = policy && typeof policy === "object" ? policy[p] || {} : {};
    const on = pol.autoRotate === true;
    const label = (ACCOUNT_PROVIDER_OPTIONS.find(([v]) => v === p) || [p, p])[1];
    return `<div class="desc" style="margin:0 0 4px">${esc(label)}: ${tag(on ? "most headroom" : "primary only", on, esc)} <label class="bi-chk"><input type="checkbox" data-v2o-acct-rotate="${esc(p)}"${on ? " checked" : ""}> Pick the account with the most headroom for each bee (I confirm my provider's terms allow using these accounts this way)</label></div>`;
  }).join("");
}

/** v2.4 Wave C2: combined multi-machine usage (combineMachineQuotas) + synced machines with Remove. */
export function machinesHtml(mq, esc = defaultEsc) {
  const ms = arr(mq?.machines);
  const provs = mq?.providers && typeof mq.providers === "object" ? Object.entries(mq.providers) : [];
  const pct = (v) => (v === null || v === undefined ? "—" : `${Math.round(Number(v))}%`);
  const summary = provs.length
    ? `<div class="desc" style="margin:0 0 6px">Combined (fresh machines): ${provs.map(([id, q]) => `${esc(id)} weekly ${esc(pct(q?.maxWeeklyPct))} · 5h ${esc(pct(q?.maxFiveHourPct))} · ${esc(Number(q?.totalActiveBees) || 0)} bees${Number(q?.staleCount) ? ` (${esc(q.staleCount)} stale)` : ""}`).join("; ")}</div>`
    : "";
  if (!ms.length) return summary + emptyHtml("No other machines pooled yet. Export a snapshot on another Hivemind and import it here.", esc);
  return summary + list(ms.map((m, i) => row(
    `<span class="bi-vsite">${esc(m?.label || "Machine")}</span> ${m?.stale ? tag("stale", false, esc) : tag("fresh", true, esc)}`,
    [m?.source === "peer" ? "pulled from paired machine" : "imported snapshot", m?.updatedAt ? `updated ${esc(clock(m.updatedAt))}` : ""].filter(Boolean).join(" · "),
    `<button type="button" class="btn-sm" data-v2o-machine-remove="${i}">Remove Machine</button>`,
    ` data-v2o-machine="${i}"`,
  )));
}

/** v2.4 Wave C2: Cursor CLI / Grok Build — honest install / version / sign-in state (never faked). */
export function extraClisHtml(clis, esc = defaultEsc) {
  const cs = arr(clis);
  if (!cs.length) return "";
  return `<div class="desc" style="margin:0 0 4px">Extra CLIs</div>` + list(cs.map((c) => {
    const state = !c?.installed ? tag("Not installed", false, esc)
      : c?.available ? tag(`installed${c?.version ? ` ${c.version}` : ""}`, true, esc)
        : c?.status === "needs_sign_in" ? tag("sign-in / API key needed", false, esc) : tag("installed, not responding", false, esc);
    const sub = !c?.installed || c?.status === "needs_sign_in" ? esc(c?.installHint || "") : [c?.binary ? esc(c.binary) : "", "lift it off SAVE in Model Controls to route bees to it"].filter(Boolean).join(" · ");
    return row(`<span class="bi-vsite">${esc(c?.label || c?.id || "CLI")}</span> ${state}`, sub, "", ` data-v2o-extra="${esc(c?.id || "")}"`);
  }));
}

/** v2.4: CLI auto-update toggle (persisted, default off) + per-CLI Check Now / Update Now / Pin / Unpin. */
export function cliWatcherHtml(res, esc = defaultEsc) {
  const auto = res?.autoUpdateEnabled === true;
  const head = `<div class="desc" style="margin:0 0 6px">CLI auto-update ${tag(auto ? "On" : "Off", auto, esc)} <label class="bi-chk"><input type="checkbox" data-v2o-cli-auto${auto ? " checked" : ""}> Update CLIs automatically every 6 hours (never while a bee uses that CLI, never a pinned CLI)</label></div>`;
  const clis = res?.clis && typeof res.clis === "object" ? Object.entries(res.clis) : [];
  if (!clis.length) return head + emptyHtml("No watched CLIs detected.", esc);
  return head + list(clis.map(([id, c]) => {
    const sub = [
      c?.version ? `installed ${esc(c.version)}` : "not detected",
      c?.pinnedVersion ? `pinned ${esc(c.pinnedVersion)}` : "",
      c?.updateAvailable && c?.latestVersion ? `update ${esc(c.latestVersion)} available` : c?.latestVersion && c?.version ? "up to date" : "",
      c?.previousVersion ? `previous ${esc(c.previousVersion)}` : "",
      c?.pendingDiff?.hasBreakingChange ? "flag change needs review" : "",
      c?.updating ? "updating…" : "",
    ].filter(Boolean).join(" · ");
    const key = esc(id);
    const acts = [
      `<button type="button" class="btn-sm" data-v2o-cli-check="${key}">Check Now</button>`,
      c?.updatable && c?.version && !c?.pinnedVersion ? `<button type="button" class="btn-sm" data-v2o-cli-update="${key}"${c?.updating ? " disabled" : ""}>Update Now</button>` : "",
      c?.pinnedVersion ? `<button type="button" class="btn-sm" data-v2o-cli-unpin="${key}">Unpin</button>`
        : c?.version ? `<button type="button" class="btn-sm" data-v2o-cli-pin="${key}">Pin ${esc(c.version)}</button>` : "",
    ].filter(Boolean).join("");
    return row(`<span class="bi-vsite">${esc(c?.label || id)}</span>`, sub, acts, ` data-v2o-cli="${key}"`);
  }));
}

/** v2.4: pending remote approval tickets on the desktop (the same ones a paired phone sees) with Approve / Deny. */
export function remoteApprovalsHtml(tickets, esc = defaultEsc) {
  const ts = arr(tickets);
  if (!ts.length) return "";
  return `<div class="desc" style="margin:0 0 4px">Pending approvals (also shown on paired phones)</div>` + list(ts.map((t, i) => {
    const a = arr(t?.args);
    const label = a[1] || t?.reason || t?.command || "Request";
    const sub = [a[0] ? esc(a[0]) : "", t?.cwd ? `in ${esc(t.cwd)}` : "", t?.expiresAt ? `ticket expires ${esc(clock(t.expiresAt))}` : ""].filter(Boolean).join(" · ");
    const acts = `<button type="button" class="btn-sm" data-v2o-remote-approve="${i}">Approve</button><button type="button" class="btn-sm" data-v2o-remote-deny="${i}">Deny</button>`;
    return row(`<span class="bi-vsite">${esc(label)}</span>`, sub, acts, ` data-v2o-remote-ticket="${i}"`);
  }));
}

/** v2.4: honest Opt-in Web Push status (never the private key, never subscription secrets). */
export function webPushHtml(cfg, esc = defaultEsc) {
  if (!cfg || typeof cfg !== "object") return "";
  const on = cfg.enabled === true;
  const parts = [
    `${tag(on ? "On" : "Off", on, esc)} ${esc(cfg.status || "")}`,
    on && cfg.hasKeys && cfg.vapidPublicKey ? `VAPID public key <code>${esc(String(cfg.vapidPublicKey).slice(0, 24))}…</code>` : "",
    on ? `${esc(Number(cfg.subscriptionCount) || 0)} stored subscription${Number(cfg.subscriptionCount) === 1 ? "" : "s"} · delivering: ${cfg.delivering === true ? "yes" : "no"}` : "",
  ].filter(Boolean);
  return parts.join("<br>");
}

/** v2.4 Wave C2: peer sync — listener state, one-time invite, peers / joined machines, shared + received items. */
export function peerSyncHtml(sync, esc = defaultEsc, { invite = null } = {}) {
  if (!sync || typeof sync !== "object") return "";
  const parts = [];
  if (invite?.code) parts.push(`<div class="bi-summary" role="status">Invite code (one-time, expires ${esc(clock(invite.expiresAt))}): <code>${esc(invite.code)}</code></div>`);
  const peers = arr(sync.peers).filter((p) => !p?.revoked);
  const remotes = arr(sync.remotes);
  if (remotes.length) parts.push(`<div class="desc" style="margin:6px 0 4px">Peers you joined</div>` + list(remotes.map((r, i) => row(
    `<span class="bi-vsite">${esc(r?.label || "Peer")}</span> ${r?.lastError ? tag("sync failed", false, esc) : r?.lastSyncAt ? tag("synced", true, esc) : tag("not synced yet", false, esc)}`,
    [esc(r?.url || ""), r?.lastSyncAt ? `last sync ${esc(clock(r.lastSyncAt))}` : "", r?.lastError ? esc(r.lastError) : ""].filter(Boolean).join(" · "),
    `<button type="button" class="btn-sm" data-v2o-peer-sync-now="${i}">Sync Now</button><button type="button" class="btn-sm" data-v2o-peer-remote-revoke="${i}">Revoke Peer</button>`,
    ` data-v2o-peer-remote="${i}"`,
  ))));
  if (peers.length) parts.push(`<div class="desc" style="margin:6px 0 4px">Peers that joined you</div>` + list(peers.map((p) => row(
    `<span class="bi-vsite">${esc(p?.label || "Peer")}</span> ${tag("active", true, esc)}`,
    p?.lastSeenAt ? `last seen ${esc(clock(p.lastSeenAt))}` : "",
    `<button type="button" class="btn-sm" data-v2o-peer-revoke="${esc(p?.peerId || "")}">Revoke Peer</button>`,
  ))));
  const shared = arr(sync.shared);
  parts.push(`<div class="desc" style="margin:6px 0 4px">You share</div>` + (shared.length ? list(shared.map((x, i) => row(
    `<span class="bi-vsite">${esc(x?.title || "Shared item")}</span> ${tag(x?.kind || "note", true, esc)}`,
    `${esc(String(x?.body || "").length)} chars`,
    `<button type="button" class="btn-sm" data-v2o-peer-unshare="${i}">Stop Sharing</button>`,
  ))) : emptyHtml("Nothing shared yet.", esc)));
  const got = arr(sync.received).flatMap((r) => arr(r?.items).map((it) => ({ ...it, from: r?.label })));
  if (got.length) parts.push(`<div class="desc" style="margin:6px 0 4px">Received from peers</div>` + list(got.slice(0, 50).map((x) => row(
    `<span class="bi-vsite">${esc(x?.title || "Item")}</span> ${tag(x?.kind || "note", true, esc)}`,
    `from ${esc(x?.from || "peer")}${x?.body ? ` · ${esc(String(x.body).slice(0, 160))}` : ""}`,
  ))));
  return parts.join("");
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

export function wireV2OptionsPanel(container, { api = defaultApi, apiDelete = defaultApiDelete, toast = defaultToast, esc = defaultEsc, aiHead = null, onAiHeadChange = null, eventTarget = globalThis, nativeInvoke = defaultNativeInvoke() } = {}) {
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
  let remote = { status: null, devices: [], pin: null, approvals: [] };
  let remotePollTimer = 0;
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
    put("[data-v2o-remote-approvals-out]", remoteApprovalsHtml(on ? remote.approvals : [], esc));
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
    // v2.4: the live approval tickets (same list a paired phone polls) load only when some are pending
    if (remote.status?.enabled === true && Number(remote.status?.pendingApprovals) > 0) {
      try { remote.approvals = arr((await api(V2_OPTIONS_ROUTES.remoteApprovals))?.approvals).filter((t) => t && typeof t.id === "string"); } catch { remote.approvals = []; }
    } else remote.approvals = [];
    renderRemote();
    // while the listener runs, keep status + approvals live (a phone may approve / pair at any moment)
    if (!remotePollTimer && remote.status?.enabled === true && container.isConnected !== false) {
      remotePollTimer = setTimeout(() => { remotePollTimer = 0; if (container.isConnected !== false) loadRemote(); }, REMOTE_POLL_MS);
      remotePollTimer?.unref?.();
    }
  }
  let pluginHost = null; let pluginConfirm = -1;
  const renderPlugins = () => put("[data-v2o-plugins-out]", pluginsHtml(plugins, esc, { confirmUninstall: pluginConfirm, openIds: pluginHost ? pluginHost.active() : [] }));
  async function loadPlugins() {
    try {
      const res = await api(V2_OPTIONS_ROUTES.plugins);
      plugins = arr(res?.plugins);
      if (pluginConfirm >= plugins.length) pluginConfirm = -1;
      if (pluginHost) for (const id of pluginHost.active()) if (!plugins.some((p) => p?.id === id && p.enabled)) pluginHost.close(id); // disabled / removed -> frame gone
      renderPlugins();
    } catch (err) { plugins = []; put("[data-v2o-plugins-out]", errorHtml("plugins", err, esc)); }
  }
  async function loadWorkflows() {
    try {
      wfs = arr((await api(V2_OPTIONS_ROUTES.workflows))?.workflows);
      if (wfConfirmDelete >= wfs.length) wfConfirmDelete = -1;
      renderWorkflows();
      pollRunsSoon();
    } catch (err) { wfs = []; put("[data-v2o-workflows-out]", errorHtml("workflows", err, esc)); }
  }
  let accts = []; let acctPolicy = {}; let machineQuotas = null; let acctConfirm = -1;
  const renderAccounts = () => {
    put("[data-v2o-accounts-out]", accountsHtml(accts, esc, { confirmRemove: acctConfirm }));
    put("[data-v2o-acct-policy-out]", accountPolicyHtml(accts, acctPolicy, esc));
    put("[data-v2o-machines-out]", machinesHtml(machineQuotas, esc));
  };
  async function loadAccounts() {
    try {
      const r = await api(V2_OPTIONS_ROUTES.accounts);
      accts = arr(r?.accounts).map((a) => ({ id: a?.id, provider: a?.provider, label: a?.label, active: a?.active === true, headroom: a?.headroom ?? null, runs: a?.runs ?? 0, limitedUntil: a?.limitedUntil ?? null })); // never the config folder
      acctPolicy = r?.policy && typeof r.policy === "object" ? r.policy : {};
      machineQuotas = r?.machineQuotas && typeof r.machineQuotas === "object" ? r.machineQuotas : null;
      if (acctConfirm >= accts.length) acctConfirm = -1;
      renderAccounts();
    } catch (err) { accts = []; put("[data-v2o-accounts-out]", errorHtml("accounts", err, esc)); }
  }
  async function loadExtraClis() {
    try { put("[data-v2o-extra-out]", extraClisHtml((await api(V2_OPTIONS_ROUTES.extraClis))?.clis, esc)); } catch (err) { put("[data-v2o-extra-out]", errorHtml("extra CLI status", err, esc)); }
  }
  async function loadCli() {
    try { cliRes = await api(V2_OPTIONS_ROUTES.cliWatcher); put("[data-v2o-cli-out]", cliWatcherHtml(cliRes, esc)); } catch (err) { cliRes = null; put("[data-v2o-cli-out]", errorHtml("CLI watcher status", err, esc)); }
  }
  let peerSync = null; let peerInvite = null;
  const peerToggle = q("[data-v2o-peer-toggle]");
  const peerLan = q("[data-v2o-peer-lan]");
  const peerInviteBtn = q("[data-v2o-peer-invite]");
  function renderPeerSync() {
    const l = peerSync?.listener;
    const on = l?.listening === true;
    if (!on || !(Number(peerInvite?.expiresAt) > Date.now())) peerInvite = on && Number(peerInvite?.expiresAt) > Date.now() ? peerInvite : null;
    if (peerToggle) { peerToggle.disabled = !peerSync; peerToggle.textContent = on ? "Stop Peer Listener" : "Start Peer Listener"; }
    if (peerInviteBtn) peerInviteBtn.disabled = !on;
    if (peerLan) { peerLan.disabled = on; if (on) peerLan.checked = l?.lan === true; }
    put("[data-v2o-peer-status-out]", peerSync ? (on ? `${tag("Listening", true, esc)} ${esc(l.lan ? arr(l.lanUrls).join(" · ") || l.url : l.url)}${l.lan ? "" : " (this computer only)"}` : `${tag("Off", false, esc)} No peer listener is running.`) : "");
    put("[data-v2o-peer-sync-out]", peerSyncHtml(peerSync, esc, { invite: peerInvite }));
  }
  const takeSync = (r) => {
    if (!r || typeof r !== "object") return;
    const src = r.sync && typeof r.sync === "object" ? r.sync : r;
    if (src.listener || src.shared || src.remotes) peerSync = { listener: src.listener, peers: arr(src.peers), remotes: arr(src.remotes).map((x) => ({ remoteId: x?.remoteId, url: x?.url, label: x?.label, lastSyncAt: x?.lastSyncAt, lastError: x?.lastError })), shared: arr(src.shared), received: arr(src.received) };
  };
  async function loadPeers() {
    try {
      const r = await api(V2_OPTIONS_ROUTES.peers);
      put("[data-v2o-peers-out]", peersHtml(r?.peers, esc));
      takeSync(r);
      renderPeerSync();
    } catch (err) { put("[data-v2o-peers-out]", errorHtml("peers", err, esc)); }
  }
  const peerAction = (action, payload, done) => guarded(async () => {
    try {
      const r = await api(`${V2_OPTIONS_ROUTES.peerSync}/${action}`, payload);
      takeSync(r);
      if (typeof done === "function") done(r);
    } catch (err) { toast(`Peer sync: ${errText(err)}`, { error: true }); }
    renderPeerSync();
  });
  if (peerToggle) peerToggle.onclick = () => {
    const stopping = peerSync?.listener?.listening === true;
    return peerAction(stopping ? "stop" : "start", stopping ? {} : { lan: Boolean(peerLan?.checked) }, () => { peerInvite = null; toast(stopping ? "Peer listener stopped" : "Peer listener started", { ms: 2000 }); });
  };
  if (peerInviteBtn) peerInviteBtn.onclick = () => peerAction("invite", {}, (r) => { peerInvite = typeof r?.code === "string" ? { code: r.code, expiresAt: Number(r.expiresAt) || 0 } : null; });
  const peerJoin = q("[data-v2o-peer-join]");
  if (peerJoin) peerJoin.onclick = () => {
    const urlEl = q("[data-v2o-peer-join-url]"); const codeEl = q("[data-v2o-peer-join-code]");
    return peerAction("join", { url: String(urlEl?.value ?? "").trim(), code: String(codeEl?.value ?? "").trim() }, () => { if (codeEl) codeEl.value = ""; toast("Joined peer — use Sync Now to exchange shared items", { ms: 2600 }); });
  };
  const peerSharePlan = q("[data-v2o-peer-share-plan]");
  if (peerSharePlan) peerSharePlan.onclick = () => peerAction("share", { kind: "plan" }, () => toast("Active plan shared with your peers", { ms: 2000 }));
  const peerShareNote = q("[data-v2o-peer-share-note]");
  if (peerShareNote) peerShareNote.onclick = () => {
    const t = q("[data-v2o-peer-note-title]"); const b = q("[data-v2o-peer-note-body]");
    const body = String(b?.value ?? "").trim();
    if (!body) { toast("Write the note first", { error: true }); return; }
    return peerAction("share", { kind: "note", title: String(t?.value ?? "").trim(), body }, () => { if (t) t.value = ""; if (b) b.value = ""; toast("Note shared", { ms: 1800 }); });
  };
  const peerSyncOut = q("[data-v2o-peer-sync-out]");
  if (peerSyncOut) peerSyncOut.onclick = (e) => {
    const t = e?.target;
    const hit = (a) => t?.closest?.(`[${a}]`);
    const at = (a) => hit(a)?.getAttribute?.(a);
    if (hit("data-v2o-peer-sync-now")) { const r = peerSync?.remotes?.[Number(at("data-v2o-peer-sync-now"))]; if (r?.remoteId) return peerAction("now", { remoteId: r.remoteId }, (x) => toast(`Synced: ${Number(x?.receivedCount) || 0} received, ${Number(x?.pushedCount) || 0} sent`, { ms: 2400 })); return; }
    if (hit("data-v2o-peer-remote-revoke")) { const r = peerSync?.remotes?.[Number(at("data-v2o-peer-remote-revoke"))]; if (r?.remoteId) return peerAction("revoke", { remoteId: r.remoteId }, () => toast("Peer removed", { ms: 1800 })); return; }
    if (hit("data-v2o-peer-revoke")) { const id = String(at("data-v2o-peer-revoke") || ""); if (id) return peerAction("revoke", { peerId: id }, () => toast("Peer revoked", { ms: 1800 })); return; }
    if (hit("data-v2o-peer-unshare")) { const x = peerSync?.shared?.[Number(at("data-v2o-peer-unshare"))]; if (x?.id) return peerAction("unshare", { id: x.id }); }
  };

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

  // ---- v2.4 Saved Workflows: New / Edit form, Run Now (+ live status), Schedule toggle, Open chat, Delete
  let wfs = [];
  let wfEditing = null; // workflow id being edited, or null for New
  let wfConfirmDelete = -1;
  let wfPollTimer = 0;
  const wfForm = q("[data-v2o-wf-form]");
  const wfName = q("[data-v2o-wf-name]");
  const wfDesc = q("[data-v2o-wf-desc]");
  const wfSteps = q("[data-v2o-wf-steps]");
  const wfSchedOn = q("[data-v2o-wf-sched-on]");
  const wfSchedKind = q("[data-v2o-wf-sched-kind]");
  const wfSchedValue = q("[data-v2o-wf-sched-value]");
  const later = (fn, ms) => { const t = setTimeout(fn, ms); t?.unref?.(); return t; };
  const renderWorkflows = () => put("[data-v2o-workflows-out]", workflowsHtml(wfs, esc, { confirmDelete: wfConfirmDelete }));
  function openWfForm(w = null, { schedule = false } = {}) {
    wfEditing = w?.id || null;
    if (wfForm) wfForm.hidden = false;
    if (wfName) wfName.value = w?.name || "";
    if (wfDesc) wfDesc.value = w?.description || "";
    if (wfSteps) wfSteps.value = arr(w?.steps).map((s) => s?.prompt || "").join("\n---\n");
    const sc = w?.scheduledTask?.schedule;
    if (wfSchedOn) wfSchedOn.checked = Boolean(w?.scheduledTask) || schedule;
    if (wfSchedKind) wfSchedKind.value = sc?.kind === "daily" || sc?.kind === "cron" ? sc.kind : "interval";
    if (wfSchedValue) wfSchedValue.value = sc?.kind === "daily" ? sc.timeHHMM || "" : sc?.kind === "cron" ? sc.cron || "" : sc?.kind === "interval" ? String(sc.everyMinutes || "") : "";
    put("[data-v2o-wf-form-out]", wfEditing ? "Editing a saved workflow." : "");
    try { wfName?.focus?.(); } catch { /* headless */ }
  }
  const closeWfForm = () => { wfEditing = null; if (wfForm) wfForm.hidden = true; put("[data-v2o-wf-form-out]", ""); };
  async function saveWorkflow() {
    const steps = parseWorkflowSteps(wfSteps?.value);
    const name = String(wfName?.value ?? "").trim();
    if (!name) { put("[data-v2o-wf-form-out]", `<div class="bi-summary" role="alert">Give the workflow a name.</div>`); return; }
    if (!steps.length) { put("[data-v2o-wf-form-out]", `<div class="bi-summary" role="alert">Add at least one step prompt.</div>`); return; }
    let schedule;
    try { schedule = wfSchedOn?.checked ? workflowScheduleFromForm(wfSchedKind?.value, wfSchedValue?.value) : (wfEditing ? null : undefined); } catch (err) {
      put("[data-v2o-wf-form-out]", `<div class="bi-summary" role="alert">${esc(errText(err))}</div>`); return;
    }
    const payload = { name, description: String(wfDesc?.value ?? "").trim(), steps, ...(schedule !== undefined ? { schedule } : {}) };
    try {
      await api(wfEditing ? `${V2_OPTIONS_ROUTES.workflows}/${encodeURIComponent(wfEditing)}` : V2_OPTIONS_ROUTES.workflows, payload);
      toast(wfEditing ? "Workflow saved" : "Workflow created", { ms: 2000 });
      closeWfForm();
    } catch (err) {
      put("[data-v2o-wf-form-out]", `<div class="bi-summary" role="alert">Not saved: ${esc(errText(err))}</div>`);
      return;
    }
    await loadWorkflows();
  }
  /** While a run is in progress, refresh its status badge every few seconds (stops when nothing runs / card closed). */
  function pollRunsSoon() {
    if (wfPollTimer || container.isConnected === false || !wfs.some((w) => w?.lastRun?.status === "running")) return;
    wfPollTimer = later(async () => { wfPollTimer = 0; if (container.isConnected !== false) await loadWorkflows(); }, WORKFLOW_POLL_MS);
  }
  const wfNew = q("[data-v2o-workflows-new]");
  if (wfNew) wfNew.onclick = () => openWfForm(null);
  const wfSave = q("[data-v2o-wf-save]");
  if (wfSave) wfSave.onclick = () => guarded(saveWorkflow);
  const wfCancel = q("[data-v2o-wf-cancel]");
  if (wfCancel) wfCancel.onclick = () => closeWfForm();
  const wfOut = q("[data-v2o-workflows-out]");
  if (wfOut) wfOut.onclick = (e) => {
    const t = e?.target;
    const hit = (a) => t?.closest?.(`[${a}]`);
    const kinds = ["data-v2o-wf-run", "data-v2o-wf-sched", "data-v2o-wf-open", "data-v2o-wf-edit", "data-v2o-wf-delete"];
    const kind = kinds.find((a) => hit(a));
    if (!kind) return;
    const w = wfs[Number(hit(kind).getAttribute?.(kind))];
    if (!w?.id) return;
    const base = `${V2_OPTIONS_ROUTES.workflows}/${encodeURIComponent(w.id)}`;
    if (kind !== "data-v2o-wf-delete" && wfConfirmDelete >= 0) { wfConfirmDelete = -1; renderWorkflows(); }
    if (kind === "data-v2o-wf-edit") { openWfForm(w); return; }
    if (kind === "data-v2o-wf-open") {
      try {
        if (typeof eventTarget?.dispatchEvent === "function" && typeof CustomEvent === "function") eventTarget.dispatchEvent(new CustomEvent(OPEN_THREAD_EVENT, { detail: { threadId: w.lastRun.threadId } }));
      } catch { /* headless */ }
      return;
    }
    if (kind === "data-v2o-wf-sched" && !w.scheduledTask) { openWfForm(w, { schedule: true }); return; }
    if (kind === "data-v2o-wf-delete" && wfConfirmDelete !== wfs.indexOf(w)) { wfConfirmDelete = wfs.indexOf(w); renderWorkflows(); return; }
    return guarded(async () => {
      try {
        if (kind === "data-v2o-wf-run") {
          const r = await api(`${base}/run`, {});
          toast(r?.ok === false ? `Workflow failed to start: ${r.error || "error"}` : `“${w.name}” started — ${arr(w.steps).length} step${arr(w.steps).length === 1 ? "" : "s"} sent to its chat`, r?.ok === false ? { error: true } : { ms: 2600 });
        } else if (kind === "data-v2o-wf-sched") {
          const on = !w.scheduledTask.enabled;
          await api(`${base}/schedule`, { enabled: on });
          toast(on ? "Workflow schedule on" : "Workflow schedule paused", { ms: 2000 });
        } else if (kind === "data-v2o-wf-delete") {
          wfConfirmDelete = -1;
          await apiDelete(base);
          toast("Workflow deleted", { ms: 2000 });
        }
      } catch (err) {
        toast(`Workflow action failed: ${errText(err)}`, { error: true });
      }
      await loadWorkflows();
    });
  };

  // ---- v2.4 CLI auto-update: opt-in toggle + per-CLI Check Now / Update Now / Pin / Unpin
  let cliRes = null;
  const cliOut = q("[data-v2o-cli-out]");
  if (cliOut) cliOut.onclick = (e) => {
    const t = e?.target;
    const hit = (a) => t?.closest?.(`[${a}]`);
    const auto = hit("data-v2o-cli-auto");
    if (auto) {
      const enabled = Boolean(auto.checked);
      return guarded(async () => {
        try {
          await api(V2_OPTIONS_ROUTES.cliConfig, { autoUpdateEnabled: enabled });
          toast(enabled ? "CLI auto-update on" : "CLI auto-update off", { ms: 2000 });
        } catch (err) { toast(`Auto-update setting not saved: ${errText(err)}`, { error: true }); }
        await loadCli();
      });
    }
    const kind = ["data-v2o-cli-check", "data-v2o-cli-update", "data-v2o-cli-pin", "data-v2o-cli-unpin"].find((a) => hit(a));
    if (!kind) return;
    const id = String(hit(kind).getAttribute?.(kind) || "");
    const c = cliRes?.clis?.[id];
    if (!c) return;
    const base = `/api/v2/cli-watcher/${encodeURIComponent(id)}`;
    return guarded(async () => {
      try {
        if (kind === "data-v2o-cli-check") {
          const r = await api(`${base}/check`, {});
          toast(!r?.installed ? `${c.label || id} is not installed` : r?.cli?.updateAvailable ? `${c.label || id}: ${r.latestVersion} available` : `${c.label || id} ${r.version} is up to date`, { ms: 2600 });
        } else if (kind === "data-v2o-cli-update") {
          toast(`Updating ${c.label || id}…`, { ms: 2000 });
          const r = await api(`${base}/update`, {});
          toast(r?.changed ? `${c.label || id} updated ${r.previousVersion || "?"} → ${r.version}` : `${c.label || id} is already the latest`, { ms: 3000 });
        } else if (kind === "data-v2o-cli-pin") {
          await api(`${base}/pin`, { version: c.version });
          toast(`${c.label || id} pinned to ${c.version}`, { ms: 2000 });
        } else {
          await api(`${base}/pin`, { unpin: true });
          toast(`${c.label || id} unpinned`, { ms: 2000 });
        }
      } catch (err) { toast(`${c.label || id}: ${errText(err)}`, { error: true }); }
      await loadCli();
    });
  };

  // ---- v2.4 Remote Companion: pending approvals (synced with phones) + Opt-in Web Push
  const approvalsOut = q("[data-v2o-remote-approvals-out]");
  if (approvalsOut) approvalsOut.onclick = (e) => {
    const t = e?.target;
    const a = t?.closest?.("[data-v2o-remote-approve]");
    const d = t?.closest?.("[data-v2o-remote-deny]");
    const btn = a || d;
    if (!btn) return;
    const tk = remote.approvals[Number(btn.getAttribute?.(a ? "data-v2o-remote-approve" : "data-v2o-remote-deny"))];
    if (!tk?.id) return;
    return guarded(async () => {
      try {
        const r = await api(`${V2_OPTIONS_ROUTES.remoteApprovals}/${encodeURIComponent(tk.id)}/decide`, { decision: a ? "approve" : "deny" });
        toast(r?.applied === false ? `Recorded, but the card could not be updated: ${r.reason || "unknown"}` : a ? "Approved" : "Denied", r?.applied === false ? { error: true } : { ms: 1800 });
      } catch (err) { toast(`Decision failed: ${errText(err)}`, { error: true }); }
      await loadRemote();
    });
  };
  const pushToggle = q("[data-v2o-push-toggle]");
  const pushRegen = q("[data-v2o-push-regen]");
  const setPush = (cfg) => {
    if (pushToggle && cfg) pushToggle.checked = cfg.enabled === true;
    if (pushRegen) pushRegen.disabled = !(cfg?.enabled === true);
    if (cfg) put("[data-v2o-push-out]", webPushHtml(cfg, esc));
  };
  async function loadPush() {
    try { setPush(await api(V2_OPTIONS_ROUTES.remoteWebPush)); } catch (err) { put("[data-v2o-push-out]", errorHtml("Web Push settings", err, esc)); }
  }
  let pushLoaded = false;
  const pushBox = q(".v2o-webpush");
  if (pushBox && typeof pushBox.addEventListener === "function") pushBox.addEventListener("toggle", () => {
    if (!pushBox.open || pushLoaded) return;
    pushLoaded = true;
    loadPush();
  });
  if (pushToggle) pushToggle.onchange = () => guarded(async () => {
    const enabled = Boolean(pushToggle.checked);
    try {
      setPush(await api(V2_OPTIONS_ROUTES.remoteWebPush, { enabled }));
      toast(enabled ? "Opt-in Web Push on (HTTPS + push service still required)" : "Web Push off — plain LAN polling only", { ms: 2600 });
    } catch (err) {
      pushToggle.checked = !enabled;
      toast(`Web Push setting not saved: ${errText(err)}`, { error: true });
    }
  });
  if (pushRegen) pushRegen.onclick = () => guarded(async () => {
    try { setPush(await api(V2_OPTIONS_ROUTES.remoteWebPush, { regenerateKeys: true })); toast("New VAPID keys generated", { ms: 2000 }); } catch (err) { toast(`Keys not generated: ${errText(err)}`, { error: true }); }
  });

  const wfRefresh = q("[data-v2o-workflows-refresh]");
  if (wfRefresh) wfRefresh.onclick = () => loadWorkflows();

  // Delegated: one handler for every plugin Approve / Disable / Open / Reload / Uninstall button (referenced by index).
  const pluginsOut = q("[data-v2o-plugins-out]");
  const pluginFrameHost = q("[data-v2o-plugin-frame]");
  if (pluginsOut) pluginsOut.onclick = (e) => {
    const t = e?.target;
    const kinds = ["data-v2o-plugin-approve", "data-v2o-plugin-disable", "data-v2o-plugin-open", "data-v2o-plugin-reload", "data-v2o-plugin-uninstall"];
    const kind = kinds.find((a) => t?.closest?.(`[${a}]`));
    if (!kind) return;
    const idx = Number(t.closest(`[${kind}]`).getAttribute?.(kind));
    const p = plugins[idx];
    if (!p?.id) return;
    if (kind !== "data-v2o-plugin-uninstall" && pluginConfirm >= 0) { pluginConfirm = -1; renderPlugins(); }
    if (kind === "data-v2o-plugin-uninstall" && pluginConfirm !== idx) { pluginConfirm = idx; renderPlugins(); return; }
    if (kind === "data-v2o-plugin-open") {
      return guarded(async () => {
        try {
          pluginHost ||= createPluginHost({ api, toast, esc });
          if (pluginHost.active().includes(p.id)) pluginHost.close(p.id);
          else if (pluginFrameHost) { pluginHost.closeAll(); await pluginHost.open(p, pluginFrameHost); }
        } catch (err) { toast(`Plugin could not open: ${errText(err)}`, { error: true }); }
        renderPlugins();
      });
    }
    return guarded(async () => {
      const base = `${V2_OPTIONS_ROUTES.plugins}/${encodeURIComponent(p.id)}`;
      try {
        if (kind === "data-v2o-plugin-approve") { await api(`${base}/approve`, { approvedPermissions: arr(p?.manifest?.permissions).map(String) }); toast("Plugin approved and enabled", { ms: 2000 }); }
        else if (kind === "data-v2o-plugin-disable") { pluginHost?.close(p.id); await api(`${base}/disable`, {}); toast("Plugin disabled", { ms: 2000 }); }
        else if (kind === "data-v2o-plugin-reload") { pluginHost?.close(p.id); const r = await api(`${base}/reload`, {}); toast(r?.plugin?.requiresReapproval ? "Plugin reloaded — new permissions need approval" : "Plugin reloaded", { ms: 2200 }); }
        else { pluginConfirm = -1; pluginHost?.close(p.id); await apiDelete(base); toast("Plugin uninstalled", { ms: 2000 }); }
      } catch (err) {
        toast(`Plugin update failed: ${errText(err)}`, { error: true });
      }
      await loadPlugins();
    });
  };
  async function installPlugin(payload) {
    try {
      const r = await api(V2_OPTIONS_ROUTES.pluginsInstall, payload);
      put("[data-v2o-plugin-install-out]", `Installed ${esc(r?.plugin?.manifest?.name || r?.plugin?.id || "plugin")} — review its permissions, then Approve &amp; Enable.`);
      toast("Plugin installed (disabled until you approve it)", { ms: 2400 });
    } catch (err) {
      put("[data-v2o-plugin-install-out]", `<div class="bi-summary" role="alert">Not installed: ${esc(errText(err))}</div>`);
    }
    await loadPlugins();
  }
  const pluginFile = q("[data-v2o-plugin-file]");
  if (pluginFile) pluginFile.onchange = () => guarded(async () => {
    const files = [...(pluginFile.files || [])]; pluginFile.value = "";
    if (!files.length) return;
    if (files.some((f) => Number(f.size) > 1024 * 1024)) { put("[data-v2o-plugin-install-out]", `<div class="bi-summary" role="alert">Each file must be under 1 MB.</div>`); return; }
    let payload;
    try { payload = pluginInstallBody(await Promise.all(files.map(async (f) => ({ name: String(f.name), text: await f.text() })))); } catch (err) {
      put("[data-v2o-plugin-install-out]", `<div class="bi-summary" role="alert">${esc(errText(err))}</div>`); return;
    }
    await installPlugin(payload);
  });
  const pluginDirBtn = q("[data-v2o-plugin-install-dir]");
  if (pluginDirBtn) pluginDirBtn.onclick = () => guarded(async () => {
    const dir = String(q("[data-v2o-plugin-dir]")?.value ?? "").trim();
    if (!dir) { put("[data-v2o-plugin-install-out]", `<div class="bi-summary" role="alert">Type the plugin's local folder first.</div>`); return; }
    await installPlugin({ srcDir: dir });
  });

  // ---- v2.4 Wave C2 accounts: Add / Set Primary / Remove, per-provider opt-in, multi-machine pooling
  const acctAdd = q("[data-v2o-acct-add]");
  if (acctAdd) acctAdd.onclick = () => guarded(async () => {
    const provider = String(q("[data-v2o-acct-provider]")?.value || "");
    const labelEl = q("[data-v2o-acct-label]"); const dirEl = q("[data-v2o-acct-dir]");
    const folder = String(dirEl?.value ?? "").trim(); // sent once, never rendered back (rows show provider / label only)
    try {
      await api(V2_OPTIONS_ROUTES.accounts, { provider, label: String(labelEl?.value ?? "").trim(), ...(folder ? { folder } : {}) });
      if (labelEl) labelEl.value = ""; if (dirEl) dirEl.value = "";
      toast("Account added — sign in to the CLI with that account once", { ms: 2600 });
    } catch (err) { toast(`Account not added: ${errText(err)}`, { error: true }); }
    await loadAccounts();
  });
  const acctOut = q("[data-v2o-accounts-out]");
  if (acctOut) acctOut.onclick = (e) => {
    const t = e?.target;
    const kind = ["data-v2o-acct-primary", "data-v2o-acct-remove"].find((a) => t?.closest?.(`[${a}]`));
    if (!kind) return;
    const idx = Number(t.closest(`[${kind}]`).getAttribute?.(kind));
    const a = accts[idx];
    if (!a?.id) return;
    if (kind === "data-v2o-acct-remove" && acctConfirm !== idx) { acctConfirm = idx; renderAccounts(); return; }
    return guarded(async () => {
      try {
        if (kind === "data-v2o-acct-primary") { await api(`${V2_OPTIONS_ROUTES.accounts}/${encodeURIComponent(a.id)}/activate`, {}); toast(`${a.label || a.provider} is now the primary account`, { ms: 2000 }); }
        else { acctConfirm = -1; await apiDelete(`${V2_OPTIONS_ROUTES.accounts}/${encodeURIComponent(a.id)}`); toast("Account removed (its sign-in folder is left untouched)", { ms: 2400 }); }
      } catch (err) { toast(`Account action failed: ${errText(err)}`, { error: true }); }
      await loadAccounts();
    });
  };
  const acctPolicyOut = q("[data-v2o-acct-policy-out]");
  if (acctPolicyOut) acctPolicyOut.onclick = (e) => {
    const box = e?.target?.closest?.("[data-v2o-acct-rotate]");
    if (!box) return;
    const provider = String(box.getAttribute?.("data-v2o-acct-rotate") || "");
    const on = Boolean(box.checked);
    return guarded(async () => {
      try {
        await api(V2_OPTIONS_ROUTES.accountsPolicy, { provider, autoRotate: on, tosAcknowledged: on });
        toast(on ? "Bees now use the account with the most headroom" : "Bees use the primary account only", { ms: 2200 });
      } catch (err) { toast(`Not saved: ${errText(err)}`, { error: true }); }
      await loadAccounts();
    });
  };
  const machineJson = q("[data-v2o-machine-json]");
  const machineExport = q("[data-v2o-machine-export]");
  if (machineExport) machineExport.onclick = () => guarded(async () => {
    try {
      const r = await api(V2_OPTIONS_ROUTES.machinesExport);
      const text = JSON.stringify(r?.snapshot ?? {}, null, 2);
      if (machineJson) machineJson.value = text;
      try { await globalThis.navigator?.clipboard?.writeText?.(text); toast("Snapshot copied — import it on your other Hivemind", { ms: 2400 }); } catch { toast("Snapshot ready in the box below", { ms: 2000 }); }
    } catch (err) { toast(`Export failed: ${errText(err)}`, { error: true }); }
  });
  const machineImport = q("[data-v2o-machine-import]");
  if (machineImport) machineImport.onclick = () => guarded(async () => {
    let snapshot;
    try { snapshot = JSON.parse(String(machineJson?.value ?? "")); } catch { toast("Paste a snapshot JSON first", { error: true }); return; }
    try {
      const r = await api(V2_OPTIONS_ROUTES.machinesSync, { snapshot: snapshot?.snapshot && typeof snapshot.snapshot === "object" ? snapshot.snapshot : snapshot });
      if (machineJson) machineJson.value = "";
      toast(`Pooled ${r?.machine?.label || "machine"}`, { ms: 2000 });
    } catch (err) { toast(`Import failed: ${errText(err)}`, { error: true }); }
    await loadAccounts();
  });
  const machinePull = q("[data-v2o-machine-pull]");
  if (machinePull) machinePull.onclick = () => guarded(async () => {
    const tokEl = q("[data-v2o-machine-token]");
    try {
      const r = await api(V2_OPTIONS_ROUTES.machinesSync, { peerUrl: String(q("[data-v2o-machine-url]")?.value ?? "").trim(), deviceToken: String(tokEl?.value ?? "").trim() });
      toast(`Pulled usage from ${r?.machine?.label || "machine"}`, { ms: 2000 });
    } catch (err) { toast(`Pull failed: ${errText(err)}`, { error: true }); }
    if (tokEl) tokEl.value = ""; // the device token is never kept in the page
    await loadAccounts();
  });
  const machinesOut = q("[data-v2o-machines-out]");
  if (machinesOut) machinesOut.onclick = (e) => {
    const btn = e?.target?.closest?.("[data-v2o-machine-remove]");
    if (!btn) return;
    const m = arr(machineQuotas?.machines)[Number(btn.getAttribute?.("data-v2o-machine-remove"))];
    if (!m?.machineId) return;
    return guarded(async () => {
      try { await apiDelete(`${V2_OPTIONS_ROUTES.machines}/${encodeURIComponent(m.machineId)}`); toast("Machine removed from the pool", { ms: 2000 }); } catch (err) { toast(`Remove failed: ${errText(err)}`, { error: true }); }
      await loadAccounts();
    });
  };

  const refresh = () => {
    const jobs = [];
    if (adToggle || q("[data-v2o-adblock-out]")) jobs.push(loadAdblock());
    if (remoteToggle || q("[data-v2o-remote-out]")) jobs.push(loadRemote());
    if (pluginsOut) jobs.push(loadPlugins());
    if (wfRefresh || q("[data-v2o-workflows-out]")) jobs.push(loadWorkflows());
    if (q("[data-v2o-accounts-out]")) jobs.push(loadAccounts());
    if (q("[data-v2o-extra-out]")) jobs.push(loadExtraClis());
    if (q("[data-v2o-cli-out]")) jobs.push(loadCli());
    if (q("[data-v2o-peers-out]")) jobs.push(loadPeers());
    return Promise.all(jobs);
  };
  const ready = refresh();
  return { ready, refresh, workflows: () => wfs.slice(), plugins: () => plugins.slice(), accounts: () => accts.slice(), peerSync: () => (peerSync ? { ...peerSync } : null), pluginFrames: () => (pluginHost ? pluginHost.active() : []), remote: () => ({ ...remote, devices: remote.devices.slice() }), aiHead: () => ({ ...headChoice }), saveAiHead: saveHead };
}

/** Mount one or more v2.x Options cards cleanly into their matching Settings category container. */
export function mountV2OptionsPanel(container, deps = {}) {
  if (!container) return null;
  container.innerHTML = v2OptionsCardHtml(deps?.cards);
  return wireV2OptionsPanel(container, deps);
}
