// Settings modal (2-column snap layout): UI style switch + palettes, Account Safety Guards, Hardware & Anti-Lockup
// Guards, Voice agent (mode, model, push-to-talk, encrypted BYO keys), CLI paths & local models, Review Council.
// Style / palette apply live; API keys save immediately to the encrypted key store; everything else saves on "Save".
//
// Owns: the Settings dialog, its page tree and search, the draft of unsaved choices, and the wiring of each page.
// Does NOT own: checking and storing settings (server/state_store.mjs), panels with their own module (extensions, storage, backup).
// Data flow: app state -> draft -> page HTML -> input changes the draft -> Save -> settings route -> onSaved -> app refresh.
// Partners: app.js (opens it, applies the look), customizer.js, keybinds.js, voice_engines.js, storage_panel.js and the other panels.
// Rules: MNU-10 (one owner of the dialog), BRW-04, WRK-19, MOD-05, SET-04, SET-06, DAT-05.
import { aboutUpdateHtml, wireAboutUpdate } from "./update_ui.js"; // v1.2.34
import { api, apiDelete, apiPatch, apiPut, esc, longName, providerColor, toast, withToken } from "./api.js";
import { SEASONS, SEASON_ICON, SEASON_LABEL } from "./seasons.js";
import { PATTERN_LABELS, SOLID_BG_PRESETS, FONT_LABELS, DENSITY_LABELS, PROVIDER_COLOR_KEYS, DEFAULT_PROVIDER_COLORS, DEFAULT_APPEARANCE, BG_SCOPE_LABELS, WINDOW_EFFECT_LABELS } from "./customizer.js";
import { createKeybindsEditor } from "./keybinds.js";
import { CLI_ICON_KEYS, CLI_ICON_LABELS, CLI_ICON_ACCEPT, CLI_ICON_MAX_BYTES, cliBadgeHtml, validateCliIconDataUrl } from "./cli_icons.js";
import { renderExtensions } from "./extensions_panel.js";
import { renderCliUpdates, cliUpdatesHtml } from "./cli_updates_panel.js"; // v2.5.0 Settings › CLI & Model Updates
import { mountLiveSyncPanel } from "./live_sync_panel.js";
import { learnedCorrectionsHtml, wireLearnedCorrections } from "./spell_learned_ui.js";
import { mountBrowserImportPanel } from "./browser_import_panel.js";
import { mountBackupSyncPanel } from "./backup_sync_panel.js"; // v2.0.0 Phase 1 Backup & Sync
import { mountLocalImagePanel } from "./local_image_panel.js"; // v2.8.4 (WRK-25)
import { mountStoragePanel, modelsDirBadgeHtml } from "./storage_panel.js"; // v2.4.3 Storage & Cleanup + models folder
import { mountV2OptionsPanel } from "./v2_options_panel.js"; // v2.0.0 Int 4B v2.0 Tools cards
import { capabilityDefaultsRows } from "./capability_picker.js";
import { LINK_CLICK_TYPES, LINK_CLICK_OPTIONS, LINK_CLICK_TYPE_LABELS, LINK_CLICK_TYPE_HINTS, LINK_CLICK_ACTION_LABELS, linkClickAction } from "./link_click.js"; // v2.3 Chat Links
import { ASPECT_BUCKETS, ASPECT_LABELS, profileNames, isBuiltinProfile, PANEL_IDS, PANEL_TITLES, listPanels, activeTree, SNAP_STEPS, PROFILE_OPT_LIMITS, DEFAULT_MIN_SIZES, panelTitle } from "./flex_tree.js";
import { TTS_ENGINE_IDS, STT_ENGINE_IDS, TTS_ENGINE_INFO, STT_ENGINE_INFO, fmtBytes, activeVoice } from "./voice_engines.js"; // v1.2.34

// ==== Pages — sections, the page tree and its helpers ====
const PALETTES = [
  ["obsidian", "Obsidian", "#f5b942"], ["amber", "Amber", "#f59e0b"], ["emerald", "Emerald", "#34d399"], ["sakura", "Sakura", "#fb7185"],
  ["amethyst", "Amethyst", "#c084fc"], ["cyan", "Cyan", "#38bdf8"], ["light", "Light", "#c98b1e"],
];
const SECTIONS = [["appearance", "Appearance & Customizer"], ["ai_head", "AI Head"], ["layout", "Layout Profiles & Docking"], ["keybinds", "Keybinds"], ["window", "Window, Tray & Startup"], ["safety", "Account Safety Guards"], ["hardware", "Hardware & Anti-Lockup"], ["voice", "Voice"], ["clis", "CLI Paths & Accounts"], ["cli_updates", "CLI & Model Updates"], ["council", "Review Council"], ["routing", "Smart Capability Routing"], ["local_image", "Local Image Generator"], ["rules", "User Rules"], ["workflows", "Saved Workflows"], ["extensions", "Extensions & Plugins"], ["about", "Profile & Updates"], ["browser_import", "Browser & Ad Blocker"], ["backup_sync", "Backup, Sync & Peers"], ["storage", "Storage & Cleanup"], ["remote_companion", "Remote Companion"], ["appinfo", "About"]]; // v1.2.34: About stays last
/** v1.2.3 Wave 2: the Settings sections (ids every OPTIONS_TREE leaf maps to; Quick Search uses settingsSearchIndex()). */
export const SETTINGS_SECTIONS = Object.freeze(SECTIONS.map((x) => Object.freeze([...x])));

/**
 * v1.3.14 Options Style 2: balanced natural-depth 3-level Category -> Subcategory -> Page tree.
 * Tall multi-section screens split into focused zero-scroll Pages under Subcategories; short screens stay 2-level.
 */
export const OPTIONS_TREE = Object.freeze([
  Object.freeze({
    id: "cat_general", label: "General", children: Object.freeze([
      Object.freeze({
        id: "sub_window", label: "Window & Startup", children: Object.freeze([
          Object.freeze({ id: "window::tray", sec: "window", label: "Window & Tray", keywords: "window tray startup minimize close start login hardware acceleration gpu tour exit first-time setup wizard onboarding quick setup" }),
          Object.freeze({ id: "window::spelling", sec: "window", label: "Typing & Spelling", keywords: "typing spelling autocorrect dictionary spellcheck underline red squiggle" }),
          Object.freeze({ id: "window::links", sec: "window", label: "Chat Links", keywords: "chat links click open side panel browser explorer default app image code markdown pdf video audio media folder file type" }),
          Object.freeze({ id: "window::sync", sec: "window", label: "Chat Import Folders", keywords: "live folder chat import folders claude codex antigravity" }),
        ]),
      }),
      Object.freeze({
        id: "sub_profile", label: "Profile & Updates", children: Object.freeze([ // v2.4 Wave C3: focused sub-pages
          Object.freeze({ id: "about::updates", sec: "about", label: "Profile & App Updates", keywords: "profile display name automatic updates auto-update launch check now install about" }),
          Object.freeze({ id: "about::data", sec: "about", label: "Data, Sync & Storage", keywords: "data storage sync antigravity standalone app data folder zero telemetry recovery backups" }),
        ]),
      }),
      Object.freeze({ id: "browser_import", sec: "browser_import", label: "Browser & Ad Blocker", keywords: "browser import bookmarks history chrome edge opera brave vivaldi firefox passwords vault csv autofill google profile ad tracker blocker adblock" }),
      Object.freeze({ id: "backup_sync", sec: "backup_sync", label: "Backup, Sync & Peers", keywords: "backup restore export encrypted hmdbackup sync folder snapshot onedrive google drive dropbox another pc transfer peer collaboration" }),
      Object.freeze({ id: "storage", sec: "storage", label: "Storage & Cleanup", keywords: "storage cleanup disk space appdata reclaim old backups rotation attachments quarantine temp updates legacy browser profile voice models folder external drive" }), // v2.4.3
      Object.freeze({ id: "remote_companion", sec: "remote_companion", label: "Remote Companion", keywords: "remote companion phone pin wi-fi lan paired devices approve listener" }),
      Object.freeze({ id: "appinfo", sec: "appinfo", label: "About", keywords: "about version license runtime updates check now" }),
    ]),
  }),
  Object.freeze({
    id: "cat_appearance", label: "Appearance", children: Object.freeze([
      Object.freeze({
        id: "sub_theme", label: "Theme & Colors", children: Object.freeze([
          Object.freeze({ id: "appearance::style", sec: "appearance", label: "Style & Palette", keywords: "ui style minimal command codex claude color theme palette accent" }),
          Object.freeze({ id: "appearance::colors", sec: "appearance", label: "Provider Colors & Icons", keywords: "provider bar colors custom chat icons cli badge" }),
          Object.freeze({ id: "appearance::weather", sec: "appearance", label: "Seasonal Weather", keywords: "seasonal weather critters winter spring summer autumn" }),
        ]),
      }),
      Object.freeze({
        id: "sub_chrome", label: "Chrome & Reading", children: Object.freeze([
          Object.freeze({ id: "appearance::typography", sec: "appearance", label: "Typography & Density", keywords: "font family density ui scale" }),
          Object.freeze({ id: "appearance::dividers", sec: "appearance", label: "Dividers & Glass", keywords: "divider line color thickness panel opacity glass backdrop blur" }),
          Object.freeze({ id: "appearance::panes", sec: "appearance", label: "Panes & Window Chrome", keywords: "pane gap padding corner radius title bar top bar height edge borders border color window effect mica acrylic" }),
          Object.freeze({ id: "appearance::backdrop", sec: "appearance", label: "Chat Reading Backdrop", keywords: "chat reading backdrop darkness feather softness width shading" }),
        ]),
      }),
      Object.freeze({
        id: "cat_backgrounds", label: "Backgrounds", children: Object.freeze([
          Object.freeze({ id: "appearance::bg_global", sec: "appearance", label: "Global", keywords: "global background wallpaper surface solid color pattern image slideshow folder pan zoom animation dim" }),
          Object.freeze({ id: "appearance::bg_left", sec: "appearance", label: "Left Side Panel", keywords: "left sidebar side panel background image slideshow pan zoom animation" }),
          Object.freeze({ id: "appearance::bg_right", sec: "appearance", label: "Right Side Panel", keywords: "right sidebar side panel background image slideshow pan zoom animation" }),
          Object.freeze({ id: "appearance::bg_chat", sec: "appearance", label: "Main Chat", keywords: "main chat zone project background image slideshow pan zoom animation" }),
        ]),
      }),
      Object.freeze({ id: "ai_head", sec: "ai_head", label: "AI Head", keywords: "ai head 3d 2d honeycomb avatar face glow material breathing lipsync" }),
    ]),
  }),
  Object.freeze({
    id: "cat_layout", label: "Layout & Sidebars", children: Object.freeze([
      Object.freeze({
        id: "sub_docking", label: "Profiles & Docking", children: Object.freeze([
          Object.freeze({ id: "layout::docking", sec: "layout", label: "Docking & Auto-Hide", keywords: "lock layout auto-hide top bar browser bar auto-switch aspect ratio damping margin" }),
          Object.freeze({ id: "layout::profiles", sec: "layout", label: "Saved Profiles", keywords: "saved layout profiles duplicate export import rename restore defaults closed panels" }),
          Object.freeze({ id: "layout::panels", sec: "layout", label: "Panels & Arrangement", keywords: "panel visible collapsed rail min width height zoom split arrangement mirror visual layout editor snap" }),
        ]),
      }),
    ]),
  }),
  Object.freeze({
    id: "cat_ai", label: "AI Models & Routing", children: Object.freeze([
      Object.freeze({ id: "routing", sec: "routing", label: "Routing & Queen Speed", keywords: "smart capability routing specialty quota order difficulty opus sonnet fast coordinator deep queen scout model effort prompt suggestions remembered choices" }),
      Object.freeze({ id: "clis", sec: "clis", label: "CLI Paths & Accounts", keywords: "cli paths claude codex agy qwen copilot aider opencode ollama lm studio local model pin plan label account pool extra clis watcher" }),
      Object.freeze({ id: "cli_updates", sec: "cli_updates", label: "CLI & Model Updates", keywords: "cli updates update now check for updates native npm install channel version auto-update model catalog new models opus upgrade pinned follow latest live verified reconcile refresh" }), // v2.5.0
      Object.freeze({ id: "council", sec: "council", label: "Review Council", keywords: "review council seats quick decision high council" }),
      Object.freeze({ id: "local_image", sec: "local_image", label: "Local Image Generator", keywords: "local image generator picture flux stable diffusion vulkan gpu nano banana cooldown folder steps size offline unlimited" }),
      Object.freeze({ id: "rules", sec: "rules", label: "User Rules", keywords: "user rules global rules.md instructions" }),
      Object.freeze({ id: "workflows", sec: "workflows", label: "Saved Workflows", keywords: "saved workflows automation reusable steps" }),
      Object.freeze({ id: "extensions", sec: "extensions", label: "Extensions & Plugins", keywords: "extensions local plugins skills mcp servers" }),
    ]),
  }),
  Object.freeze({
    id: "cat_voice", label: "Voice & Shortcuts", children: Object.freeze([
      Object.freeze({
        id: "sub_voice", label: "Voice & Dictation", children: Object.freeze([ // v2.4 Wave C3: focused sub-pages
          Object.freeze({ id: "voice::engines", sec: "voice", label: "Voice & Read Aloud", keywords: "voice engine realtime gpt voice tts read aloud edge online kokoro piper windows openai key anthropic key offline models download" }),
          Object.freeze({ id: "voice::dictation", sec: "voice", label: "Dictation & Mic", keywords: "dictation stt speech to text parakeet whisper zipformer moonshine microphone input test mic push to talk ptt key auto-mute silence hands-free" }),
          Object.freeze({ id: "voice::playback", sec: "voice", label: "Auto-Read & Audio Focus", keywords: "auto-read replies aloud one audio source at a time pause other tabs audio focus" }),
        ]),
      }),
      Object.freeze({ id: "keybinds", sec: "keybinds", label: "Keybinds", keywords: "keybinds shortcuts hotkeys keyboard mouse gestures" }),
    ]),
  }),
  Object.freeze({
    id: "cat_safety", label: "Safety & Hardware", children: Object.freeze([
      Object.freeze({
        id: "sub_safety", label: "Safety & Limits", children: Object.freeze([ // v2.4 Wave C3: focused sub-pages
          Object.freeze({ id: "safety::approvals", sec: "safety", label: "Permission Modes & Approvals", keywords: "permissions default conversation turbo request review read-only approvals anthropic api key mode prefer safe pools loops agent browser sites downloads allow always reset" }),
          Object.freeze({ id: "safety::workers", sec: "safety", label: "Concurrency, Worktrees & Caps", keywords: "account safety claude concurrency cooldown parallel workers local model hang watchdog stall time limit ceiling isolated git worktrees caps" }),
        ]),
      }),
      Object.freeze({ id: "hardware", sec: "hardware", label: "Hardware & Anti-Lockup", keywords: "hardware anti-lockup ram cpu gpu vram limits" }),
    ]),
  }),
]);

/** First page of every split section (carries data-sec so section shortcuts land on it). */
const OPTIONS_FIRST_LEAVES = new Set(["appearance::style", "window::tray", "layout::docking", "voice::engines", "safety::approvals", "about::updates"]);

/** Pure recursive walk over OPTIONS_TREE returning { node, path } for every leaf. */
function walkLeaves(nodes = OPTIONS_TREE, ancestors = []) {
  const out = [];
  for (const node of nodes) {
    if (node.children?.length) out.push(...walkLeaves(node.children, [...ancestors, node]));
    else out.push({ node, path: ancestors });
  }
  return out;
}

/** Find a branch node by id anywhere in OPTIONS_TREE, returning { node, parentIds, siblingIds }. */
function findBranch(branchId, nodes = OPTIONS_TREE, parentIds = []) {
  for (const node of nodes) {
    if (!node.children?.length) continue;
    if (node.id === branchId) {
      const siblingIds = nodes.filter((x) => x.children?.length && x.id !== branchId).map((x) => x.id);
      return { node, parentIds, siblingIds };
    }
    const sub = findBranch(branchId, node.children, [...parentIds, node.id]);
    if (sub) return sub;
  }
  return null;
}

// ==== Search and page lookup ====
/**
 * v2.4.2 (H5): visible badge when the active rules hit the cap - names every file whose tail was omitted (project rules
 * get their room first, so this normally lists only inherited global files). "" when nothing was cut.
 */
export function rulesTruncatedBadgeHtml(active, escFn = (x) => String(x ?? "")) {
  const om = Array.isArray(active?.omitted) ? active.omitted.filter((o) => Number(o?.omittedChars) > 0) : [];
  if (!active?.truncated && !om.length) return "";
  const list = om.map((o) => `${escFn(o.label || o.path || "rules")}: ${escFn(Number(o.omittedChars).toLocaleString("en-US"))} chars omitted`).join(" · ");
  return `<br><span class="kb-warn" data-rules-truncated role="status">⚠ Rules truncated at ${escFn(Number(active?.cap || 32000).toLocaleString("en-US"))} chars${list ? ` — ${list}` : ""}</span>`;
}

/** Pure helper: resolve a section id or bgFocus hint into its leaf id. */
export function resolveOptionsLeaf(sec = "appearance", bgFocus = "") {
  const bf = String(bgFocus || "").trim();
  if (bf === "global") return "appearance::bg_global";
  if (bf === "left_sidebar") return "appearance::bg_left";
  if (bf === "right_sidebar") return "appearance::bg_right";
  if (bf === "main_chat" || bf.startsWith("project:")) return "appearance::bg_chat";
  if (sec === "appearance") return "appearance::style";
  if (sec === "window") return "window::tray";
  if (sec === "layout") return "layout::docking";
  for (const { node } of walkLeaves()) {
    if (node.id === sec || node.sec === sec) return node.id;
  }
  return "window::tray";
}

/**
 * v2.2.2 Quick Search index: one entry per real OPTIONS_TREE page (leaf), never the stale flat section list.
 * Each: { id, sec, label, path: "Appearance › Theme & Colors", keywords }. Open with settings.open(sec, { leaf: id }).
 */
export function settingsSearchIndex() {
  return walkLeaves().map(({ node, path }) => ({
    id: node.id, sec: node.sec, label: node.label,
    path: path.map((n) => n.label).join(" › "),
    keywords: [node.keywords || "", ...path.map((n) => n.label)].join(" ").trim(),
  }));
}

/**
 * v2.8.3: the server moves a run ceiling into its range (10 -> 300). Show what was really saved in the draft and in its
 * open number fields, except where the user typed something else while the save was running.
 */
export function applySavedSafety(draft, sent, saved, inputs = []) {
  for (const k of Object.keys(sent)) if (saved && k in saved && draft[k] === sent[k]) draft[k] = saved[k];
  for (const i of inputs)
    if (i.dataset.safety in sent && Number(i.value) !== draft[i.dataset.safety])
      i.value = String(draft[i.dataset.safety]);
}

export function findOptionsLeaf(leafId) {
  for (const { node, path } of walkLeaves()) {
    if (node.id === leafId) return { path, category: path[path.length - 1] || null, leaf: node };
  }
  const first = walkLeaves()[0];
  return { path: first.path, category: first.path[first.path.length - 1] || null, leaf: first.node };
}
const PTT_KEYS = [["Space", "Space"], ["F8", "F8"], ["F9", "F9"], ["ControlRight", "Right Ctrl"], ["AltRight", "Right Alt"], ["Backquote", "` (backquote)"]];
const CLIS = ["claude", "codex", "agy", "qwen", "copilot", "aider", "opencode"];

const PROVIDER_COLOR_NAMES = { gclaude: "Google Claude", claude: "Claude", fable: "Fable", codex: "Codex", gemini: "Gemini", qwen: "Qwen", local: "Local models" };
/** v1.2.3: Settings › Window › Chat Import Folders (settings.chatImportDirs; server validates absolute paths). */
const CHAT_IMPORT_SOURCES = [["claude", "Claude Code", "~/.claude/projects"], ["codex", "Codex CLI", "~/.codex/sessions"], ["antigravity", "Antigravity", "~/.gemini/antigravity/brain"]];
const BUCKET_HINT = { portrait_9_16: "ratio < 0.85", narrow_dock: "width < 720 px", standard_16_9: "0.85 – 1.95", ultrawide_21_9: "1.95 – 2.75", superwide_32_9: "≥ 2.75" };

// ==== Model roles — Scout, Deep Queen and Coordinator choices ====
/** v1.2.30: default Scout slot (mirrors server/router.mjs DEFAULT_SCOUT_MODEL). */
export const DEFAULT_SCOUT_SLOT = Object.freeze({ providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
const SCOUT_EFFORTS = [["", "Model default"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra"]];

/**
 * v1.2.30: <option>s for the Scout / Big Reads picker from the live model catalog, grouped per CLI. The current slot is
 * always listed (even while its CLI is not installed) so the picker never silently shows a different model.
 */
export function scoutModelOptions(catalog, cur = DEFAULT_SCOUT_SLOT) {
  const curKey = `${cur.providerId}::${cur.model || ""}`;
  let found = false;
  const groups = (Array.isArray(catalog) ? catalog : []).map((g) => {
    const opts = (g.models || []).map((m) => {
      const key = `${m.providerId}::${m.model || ""}`;
      if (key === curKey) found = true;
      return `<option value="${esc(key)}"${key === curKey ? " selected" : ""}>${esc(m.label)}${m.available === false ? " (not installed)" : ""}</option>`;
    }).join("");
    return opts ? `<optgroup label="${esc(g.label || g.cli || "")}">${opts}</optgroup>` : "";
  }).join("");
  const DEFAULT_LABELS = {
    "claude::claude-opus-5-6": "Opus 5.6 (Claude Code)",
    "claude::claude-fable-5-2": "Fable 5.2 (Claude Code)",
    "claude::claude-sonnet-5-5": "Sonnet 5.5 (Claude Code)",
  };
  const fallbackLabel = DEFAULT_LABELS[curKey] || `${cur.model || "default"} (${cur.providerId})`;
  const extra = found ? "" : `<option value="${esc(curKey)}" selected>${esc(fallbackLabel)}</option>`;
  return extra + groups;
}

/** v1.2.30: Settings › Task Routing - "Auto-delegate bulky reads & scouting" + the Scout / Big Reads model picker. */
export function scoutRoutingHtml(s = {}, catalog = null) {
  const cur = s.taskModels?.scout && typeof s.taskModels.scout === "object" ? s.taskModels.scout : DEFAULT_SCOUT_SLOT;
  const cat = Array.isArray(catalog) ? catalog : [];
  const tog = (attr, checked, label, hint) => `<label class="toggle"><span>${label}<small>${hint}</small></span><input type="checkbox" class="sw" ${attr} ${checked ? "checked" : ""}></label>`;
  const on = s.autoDelegateReads !== false;
  return `<div class="set-sec" data-task-routing><h3>Task Routing · Queen Bee quota protection</h3><p class="desc">Big file scans, chat / history mining, repo-wide audits, heavy grepping and bulk copy / summarize jobs go to a cheap read-only <b>Scout</b> bee first. Queen Bee then plans and reviews from its compact brief instead of spending Deep Queen quota. A Scout model on SAVE is never used: the cheapest available fast worker steps in.</p>
    <div class="scout-row">
      ${tog("data-autodelegate", on, "Auto-delegate bulky reads &amp; scouting", "On: Queen Bee always spawns a Scout bee for heavy reading. Off: she may read herself (scouts stay available).")}
      <div class="scout-pick"${on ? "" : " hidden"}><label class="field">Scout / Big Reads model<select data-scout-model aria-label="Scout / Big Reads model">${scoutModelOptions(cat, cur)}</select><small>Default: Sonnet 5.5 · Medium (Claude Code).</small></label>
        <label class="field">Effort<select data-scout-effort aria-label="Scout effort">${SCOUT_EFFORTS.map(([v, l]) => `<option value="${v}"${(cur.effort || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>
        <button type="button" class="btn sm ghost" data-scout-reset title="Back to Sonnet 5.5 Medium">Reset</button></div>
    </div></div>`;
}

/** v2.8.0: Settings › AI Models & Routing - which seat and which Claude model a task gets (both on by default). */
export function modelMatchingHtml(s = {}) {
  const tog = (attr, on, label, hint) => `<label class="toggle"><span>${label}<small>${hint}</small></span><input type="checkbox" class="sw" ${attr} ${on ? "checked" : ""}></label>`;
  return `<div class="set-sec" data-model-matching><h3>Match models to the work</h3><p class="desc">SAVE, quota limits and rest periods always win. A model you pinned on a card, a pinned department Lead and your Queen Bee choice are never changed.</p>
    <div class="opt-card">
      ${tog("data-specialtyrouting", s.specialtyRouting !== false, "Specialty first, fall back to quota order", "On: each Hive Studio department tries the models that suit its specialty first. Off: every department strictly follows your left-to-right model order.")}
      ${tog("data-modeltiering", s.smartModelTiering !== false, "Match the Claude model to the difficulty", "On: Sonnet 5.5 for light reading and simple docs, Opus 5.5 for routine work, Opus 5.6 for hard work and every retry. Off: each card uses its own model.")}
    </div></div>`;
}

/** v2.5.4: default Deep Queen slot (mirrors server/router.mjs DEFAULT_QUEEN_MODEL). */
export const DEFAULT_QUEEN_SLOT = Object.freeze({ providerId: "claude", model: "claude-opus-5-6", effort: "high" });
/** v1.2.32: default Fast Coordinator slot (mirrors server/router.mjs DEFAULT_COORDINATOR_MODEL). */
export const DEFAULT_COORDINATOR_SLOT = Object.freeze({ providerId: "claude", model: "claude-sonnet-5-5", effort: "medium" });

/**
 * v1.2.32 / v2.5.4: Settings › Task Routing - Deep Queen Bee model/effort picker + Fast Coordinator toggle & picker.
 * Every role is customizable; Deep Queen defaults to Opus 5.6 High (or any installed model you pick, including Fable 5.2).
 */
export function coordinatorRoutingHtml(s = {}, catalog = null) {
  const rawQ = s.taskModels?.queen && typeof s.taskModels.queen === "object" ? s.taskModels.queen : DEFAULT_QUEEN_SLOT;
  const curQ = rawQ.providerId === "fable" ? { providerId: "claude", model: rawQ.model || "claude-fable-5-2", effort: rawQ.effort === undefined ? "high" : rawQ.effort } : rawQ;
  const cur = s.taskModels?.coordinator && typeof s.taskModels.coordinator === "object" ? s.taskModels.coordinator : DEFAULT_COORDINATOR_SLOT;
  const cat = Array.isArray(catalog) ? catalog : [];
  const on = s.fastCoordinatorEnabled !== false;
  return `<div class="set-sec" data-queen-speed><h3>Queen Bee &amp; Speed · Deep Queen vs Fast Coordinator</h3><p class="desc"><b>Deep Queen Bee</b> leads architecture, tough root-cause debugging, worker failure recovery, <code>/queen</code> (or <code>/deep</code>) turns and release sign-off. <b>Fast Coordinator</b> answers quick questions, short replies, status checks and clean batch reviews in seconds. Every reply shows which one answered.</p>
    <div class="scout-row">
      <div class="scout-pick" data-queen-pick><label class="field">Deep Queen Bee model<select data-queen-model aria-label="Deep Queen Bee model">${scoutModelOptions(cat, curQ)}</select><small>Default: Opus 5.6 · High (Claude Code). Picking Fable 5.2 automatically uses Fable's dedicated weekly bucket.</small></label>
        <label class="field">Effort<select data-queen-effort aria-label="Deep Queen effort">${SCOUT_EFFORTS.map(([v, l]) => `<option value="${v}"${(curQ.effort || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>
        <button type="button" class="btn sm ghost" data-queen-reset title="Back to Opus 5.6 High">Reset</button></div>
      <label class="toggle"><span>Fast Coordinator for routine turns<small>Off: Deep Queen answers every turn (slower, deepest reasoning).</small></span><input type="checkbox" class="sw" data-fastcoord ${on ? "checked" : ""}></label>
      <div class="scout-pick"${on ? "" : " hidden"}><label class="field">Fast Coordinator model<select data-coord-model aria-label="Fast Coordinator model"${on ? "" : " disabled"}>${scoutModelOptions(cat, cur)}</select><small>Default: Sonnet 5.5 · Medium (Claude Code).</small></label>
        <label class="field">Effort<select data-coord-effort aria-label="Fast Coordinator effort"${on ? "" : " disabled"}>${SCOUT_EFFORTS.map(([v, l]) => `<option value="${v}"${(cur.effort || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label>
        <button type="button" class="btn sm ghost" data-coord-reset title="Back to Sonnet 5.5 Medium">Reset</button></div>
    </div></div>`;
}

/** v1.2.34: uptime as "3h 05m" / "12m" / "40s". */
// ==== Browser permissions and About — pure HTML ====
/**
 * v2.4.4 (BRW-04) Settings › Safety "Agent Browser Permissions": the two all-sites switches, the remembered sites with a
 * per-item × and one-click reset. Edits apply at once through POST /api/agent-browser/permissions (never the Save draft).
 */
export function browserPermissionsHtml(policy = {}, escFn = (x) => String(x ?? "")) {
  const p = policy && typeof policy === "object" ? policy : {};
  const sites = Array.isArray(p.allowedOrigins) ? p.allowedOrigins : [];
  const dl = Array.isArray(p.allowedDownloadOrigins) ? p.allowedDownloadOrigins : [];
  const tg = (key, on, label, hint) => `<label class="toggle"><span>${label}<small>${hint}</small></span><input type="checkbox" class="sw" data-abp-toggle="${key}" ${on ? "checked" : ""}></label>`;
  const list = (items, kind, empty) => items.length
    ? `<ul class="abp-list" data-abp-list="${kind}">${items.map((o) => `<li class="opt-row"><span class="opt-row-title">${escFn(o)}</span><button type="button" class="btn sm ghost" data-abp-revoke="${kind}" data-abp-origin="${escFn(o)}" aria-label="Remove ${escFn(o)}" title="Remove">×</button></li>`).join("")}</ul>`
    : `<p class="desc" data-abp-empty="${kind}">${empty}</p>`;
  return `<div class="set-sec" data-subpage="approvals" data-abp><h3>Agent Browser Permissions</h3>
        <div class="opt-card">
          ${tg("allowAllOrigins", p.allowAllOrigins === true, "Allow agents on all sites without asking", "Bees and chat can open any site in your signed-in Browser without a new-site prompt.")}
          ${tg("allowAllDownloads", p.allowAllDownloads === true, "Allow agent file downloads without asking", "Agents can download files on any site without a download prompt.")}
          <p class="desc" data-abp-note>Password typing and checkout/payment actions always ask every time.</p>
          <h4>Allowed sites</h4>${list(sites, "origin", p.allowAllOrigins === true ? "Allowed on all sites (switch above is on)." : "No saved sites — agents ask before each new site.")}
          <h4>Allowed download sites</h4>${list(dl, "download", p.allowAllDownloads === true ? "Allowed on all sites for downloads (switch above is on)." : "No saved download sites — agents ask before each download.")}
          <button type="button" class="btn sm ghost" data-abp-reset>Reset all browser approvals</button>
        </div></div>`;
}

export function fmtUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : `${h}h ${String(m).padStart(2, "0")}m`;
}

/** v1.2.34 Settings › About: everything comes from GET /api/about (package.json read by the server, never hardcoded). */
export function aboutHtml(info) {
  if (!info) return `<div class="set-sec" data-about><h3>About</h3><p class="desc muted" data-about-msg>Loading app info…</p>${aboutUpdateHtml()}</div>`;
  if (info.error)
    return `<div class="set-sec" data-about><h3>About</h3><p class="desc" data-about-msg>App info is unavailable right now (${esc(info.error)}).</p></div>`;
  const r = info.runtime || {};
  const row = (k, v) => (v ? `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>` : "");
  const shell = r.shell === "desktop" ? "Desktop app (Tauri shell)" : "Browser (local server)";
  const storage = r.storage === "antigravity-sync" ? "Antigravity sync" : "Standalone (this computer)";
  return `<div class="set-sec" data-about><h3>About</h3>
    <div class="about-head"><b class="about-name">${esc(info.name || "Hivemind Desktop")}</b><span class="about-ver" data-about-version>v${esc(info.version || "?")}</span></div>
    ${info.description ? `<p class="desc about-desc">${esc(info.description)}</p>` : ""}
    <dl class="about-grid">${row("Version", info.version)}${row("License", info.license)}${row("Runs as", shell)}${row("Storage", storage)}${row("Node.js", r.node ? `v${r.node}` : "")}${row("Platform", [r.os, r.arch].filter(Boolean).join(" · "))}${row("CPU threads", r.cpus ? String(r.cpus) : "")}${row("Memory", r.memoryGb ? `${r.memoryGb} GB` : "")}${row("Server uptime", Number.isFinite(r.uptimeSec) ? fmtUptime(r.uptimeSec) : "")}</dl>
    ${aboutUpdateHtml()}
    <p class="desc muted">Runs locally on 127.0.0.1. Zero telemetry: nothing goes online here unless you check for updates.</p></div>`;
}

// ==== The dialog — draft, lazy pages and unsaved changes ====
export function createSettings({ dismissHosted = () => {}, backgrounds = null, getState, getProviders, applyStyle, onSaved, onStylePicked, customizer, layout: L, onExtensions = () => {}, keybinds = null, windowCtl = null, tour = null, setup = null, onUpdateStatus = () => {}, onInstallUpdate = () => {}, pickFolder = null, onUpdateModels = () => {}, confirmBox = null }) {
  const back = document.getElementById("modalBack");
  let section = "appearance";
  let draft = null;
  let initialDraftJson = "";
  let openerEl = null;
  let loadedSections = new Set();
  let deferApi = false;
  const API_SECTIONS = new Set(["window", "hardware", "voice", "rules", "extensions", "clis", "cli_updates", "local_image", "workflows", "remote_companion", "browser_import", "backup_sync", "storage", "appinfo"]);
  let onVoiceModels = null;
  let micTestStop = null;
  let closingConfirm = false;
  let navResizeObs = null;
  let navPinTimer = 0;
  let reapplyLeafFilter = null;

  const isDirty = () => Boolean(draft) && JSON.stringify(draft) !== initialDraftJson;

  // Every page is drawn at once but asks the server for nothing. ensureSection loads it when the user first looks at it.
  function renderDeferredDom(id) {
    const c = back.querySelector(`[data-content="${id}"]`);
    if (!c) return;
    if (id === "appinfo") {
      c.innerHTML = aboutHtml(null);
      wireAboutUpdate(c, { api, onStatus: onUpdateStatus, onInstall: onInstallUpdate, skipInitialFetch: true });
      return;
    }
    if (id === "extensions" || id === "browser_import" || id === "backup_sync" || id === "storage") return;
    const prev = section;
    const prevDefer = deferApi;
    section = id;
    deferApi = API_SECTIONS.has(id);
    try {
      render();
    } finally {
      deferApi = prevDefer;
      section = prev;
    }
    if (!API_SECTIONS.has(id)) loadedSections.add(id);
  }

  function ensureSection(id) {
    if (loadedSections.has(id)) return;
    if (!back.querySelector(`[data-content="${id}"]`)) return;
    loadedSections.add(id);
    const prev = section;
    const prevDefer = deferApi;
    section = id;
    deferApi = false;
    try {
      render();
    } finally {
      deferApi = prevDefer;
      section = prev;
    }
  }

  /** v2.4.4 (BRW-04): Agent Browser Permissions edits apply immediately (revocable remembered approvals). */
  function wireBrowserPermissions(slot) {
    if (!slot) return;
    let abpSeq = 0;
    const paint = (policy) => {
      const st = getState();
      if (st?.settings && policy) st.settings.browserApprovals = policy;
      slot.innerHTML = browserPermissionsHtml(policy || st?.settings?.browserApprovals, esc);
      wire();
    };
    const post = (patch, done) => {
      const seq = ++abpSeq;
      return api("/api/agent-browser/permissions", patch)
        .then((p) => {
          if (seq !== abpSeq) return;
          if (p) delete p.forgotten;
          paint(p);
          if (done) toast(done, { ms: 1800 });
        })
        .catch((err) => {
          if (seq !== abpSeq) return;
          toast(err.message, { error: true });
          paint(null);
        });
    };
    function wire() {
      slot.querySelectorAll("[data-abp-toggle]").forEach((i) => (i.onchange = () => post({ [i.dataset.abpToggle]: i.checked })));
      slot.querySelectorAll("[data-abp-revoke]").forEach((b) => (b.onclick = () => post(b.dataset.abpRevoke === "download" ? { revokeDownloadOrigin: b.dataset.abpOrigin } : { revokeOrigin: b.dataset.abpOrigin }, "Removed")));
      const reset = slot.querySelector("[data-abp-reset]");
      if (reset) reset.onclick = () => post({ reset: true }, "Browser approvals reset — agents will ask again");
    }
    wire();
    if (!deferApi) {
      const seq = ++abpSeq;
      api("/api/agent-browser/permissions").then((p) => { if (seq === abpSeq) paint(p); }).catch(() => {});
    }
  }

  let openOpts = {};
  // ==== Open — copy settings into a draft, build the dialog, wire tree and search ====
  function open(sec = "appearance", opts = {}) {
    dismissHosted(); // v2.6.1: a dialog living in the shared #modalBack ends properly before Settings takes its place
    section = sec;
    openOpts = opts || {};
    const ae = document.activeElement;
    openerEl = ae && ae !== document.body && !back.contains(ae) ? ae : null;
    if (onVoiceModels) { window.removeEventListener("hmd:voiceModels", onVoiceModels); onVoiceModels = null; }
    micTestStop?.();
    micTestStop = null;
    loadedSections = new Set();
    const st = getState();
    const s = st.settings || {};
    draft = {
      style: s.style || "minimal", palette: s.palette || "obsidian",
      safety: { ...(s.safety || {}) }, localModel: s.localModel || "", cliOverrides: { ...(s.cliOverrides || {}) },
      council: { seats: [...(s.council?.seats || [])], quick: [...(s.council?.quick || [])] },
      voice: { mode: "realtime", realtimeModel: "gpt-realtime-mini", pushToTalk: true, pushToTalkKey: "Space", autoMuteSec: 20, ttsEngine: "gpt", readAloudEngine: "match", sttEngine: "windows", edgeVoice: "en-US-EmmaMultilingualNeural", inputDeviceId: "", autoReadAloud: false, singleAudioAutoPause: true, ...(s.voice || {}) }, displayName: s.displayName || "",
      modelPins: { ...(s.modelPins || {}) }, // v1.2.28 per-seat Default model pins
      planLabels: { ...(s.planLabels || {}) }, // v1.2.29 optional per-seat Plan label overrides
    };
    initialDraftJson = JSON.stringify(draft);
    // v2.2.2: Quick Search opens the exact OPTIONS_TREE page ({ leaf }) when it belongs to this section
    const wantLeaf = typeof openOpts.leaf === "string" ? walkLeaves().find(({ node }) => node.id === openOpts.leaf && node.sec === sec)?.node.id : null;
    let activeLeaf = wantLeaf || resolveOptionsLeaf(sec, openOpts.bgFocus);
    const expandedCats = new Set();
    const initMeta = findOptionsLeaf(activeLeaf);
    for (const anc of initMeta.path || []) expandedCats.add(anc.id);

    const renderTree = (nodes, depth = 0) => nodes.map((node) => {
      if (!node.children?.length) {
        const secAttr = node.id === node.sec || OPTIONS_FIRST_LEAVES.has(node.id) ? ` data-sec="${esc(node.sec)}"` : "";
        const topCls = depth === 0 ? " opt-top-leaf" : "";
        return `<button type="button" class="opt-leaf${topCls}" data-leaf="${esc(node.id)}" data-depth="${depth}"${secAttr}>${esc(node.label)}</button>`;
      }
      const openCat = expandedCats.has(node.id);
      return `<div class="opt-cat${openCat ? " open" : ""}" data-cat="${esc(node.id)}" data-depth="${depth}">
        <button type="button" class="opt-cat-btn" data-cat-toggle="${esc(node.id)}" data-depth="${depth}" aria-expanded="${openCat ? "true" : "false"}"><span class="opt-chev" aria-hidden="true">${openCat ? "⌄" : "›"}</span><span>${esc(node.label)}</span></button>
        <div class="opt-branch" data-depth="${depth + 1}"${openCat ? "" : " hidden"}>${renderTree(node.children, depth + 1)}</div>
      </div>`;
    }).join("");
    const navHtml = renderTree(OPTIONS_TREE, 0);

    back.innerHTML = `<div class="modal options-a1" role="dialog" aria-modal="true" aria-label="Options">
      <header class="opt-head">
        <h2>Options</h2>
        <div class="opt-head-r">
          <input type="search" class="opt-search" data-opt-search placeholder="Search settings…" aria-label="Search settings" autocomplete="off">
          <button type="button" class="set-close" aria-label="Close">×</button>
        </div>
      </header>
      <div class="opt-main">
        <nav class="set-nav opt-tree" aria-label="Options categories">${navHtml}</nav>
        <div class="set-body opt-pane">
          <div class="opt-pane-head">
            <div class="opt-crumb" data-opt-crumb></div>
            <h3 class="opt-leaf-title" data-opt-title></h3>
          </div>
          ${SECTIONS.map(([id, t]) => `<div data-content="${id}" data-lazy-sec="${id}" hidden><div class="set-sec"><h3>${esc(t)}</h3><p class="desc muted">Open section to load…</p></div></div>`).join("")}
          <div class="set-actions"><span class="set-msg" data-msg></span><button class="btn" data-cancel>Close</button><button class="btn primary" data-save>Save changes</button></div>
        </div>
      </div>
    </div>`;
    back.hidden = false;
    back.querySelector(".set-close").onclick = () => requestClose();
    back.querySelector("[data-cancel]").onclick = () => requestClose();
    back.querySelector("[data-save]").onclick = save;
    back.onmousedown = (e) => { if (e.target === back) requestClose(); };
    // Render zero-API section DOM synchronously so search & leaf switching are instant.
    SECTIONS.forEach(([id]) => { if (id !== sec) renderDeferredDom(id); });
    ensureSection(sec);

    const body = back.querySelector(".set-body");
    const crumbEl = back.querySelector("[data-opt-crumb]");
    const titleEl = back.querySelector("[data-opt-title]");
    const searchEl = back.querySelector("[data-opt-search]");

    const classifyBlock = (secId, el) => {
      if (secId === "appearance") {
        if (el.hasAttribute("data-bg-surface-shell")) return "appearance::hidden_shell";
        if (el.hasAttribute("data-chat-backdrop-sec")) return "appearance::backdrop";
        if (el.hasAttribute("data-bg-global")) return "appearance::bg_global";
        if (el.hasAttribute("data-bg-zones")) return "appearance::bg_zones";
        if (el.hasAttribute("data-bg-projects")) return "appearance::bg_chat";
        const h = (el.querySelector("h3")?.textContent || "").trim();
        if (/^Background Surface/i.test(h)) return "appearance::hidden_shell";
        if (/^(UI Style|Color Theme)/i.test(h)) return "appearance::style";
        if (/^(Provider Bar|Custom Chat Icons)/i.test(h)) return "appearance::colors";
        if (/^Seasonal Weather/i.test(h)) return "appearance::weather";
        if (/^Typography/i.test(h)) return "appearance::typography";
        if (/^Dividers/i.test(h)) return "appearance::dividers";
        if (/^Panes/i.test(h)) return "appearance::panes";
        return "appearance::style";
      }
      if (secId === "window") {
        if (el.hasAttribute("data-spelling-sec")) return "window::spelling";
        if (el.hasAttribute("data-links-sec")) return "window::links";
        if (el.hasAttribute("data-livesync") || el.hasAttribute("data-chatdirs")) return "window::sync";
        return "window::tray";
      }
      // v2.4 Wave C3: every Voice / Safety / Profile block is tagged with its sub-page
      if (secId === "voice" || secId === "safety" || secId === "about") {
        const sub = el.getAttribute("data-subpage");
        return sub ? `${secId}::${sub}` : `${secId}::${secId === "voice" ? "engines" : secId === "safety" ? "approvals" : "updates"}`;
      }
      if (secId === "layout") {
        if (el.hasAttribute("data-aspect-profiles-sec")) return "layout::docking";
        const h = (el.querySelector("h3")?.textContent || "").trim();
        if (/^Saved Profiles/i.test(h)) return "layout::profiles";
        if (/^(Panels|Arrangement)/i.test(h)) return "layout::panels";
        return "layout::docking";
      }
      return secId;
    };

    const filterLeafContent = (leafId) => {
      for (const secId of ["appearance", "window", "layout", "voice", "safety", "about"]) {
        const wrap = back.querySelector(`[data-content="${secId}"]`);
        if (!wrap) continue;
        const zoneTarget = leafId === "appearance::bg_left" ? "left_sidebar" : leafId === "appearance::bg_right" ? "right_sidebar" : leafId === "appearance::bg_chat" ? "main_chat" : null;
        for (const blk of wrap.querySelectorAll(":scope > .set-sec")) {
          const kind = classifyBlock(secId, blk);
          if (kind === "appearance::hidden_shell") {
            blk.hidden = true;
            continue;
          }
          if (blk.dataset.dynHide === "1") { blk.hidden = true; continue; } // v2.4 Wave C3: not needed for the current choices
          if (leafId === null || !leafId.startsWith(`${secId}::`)) {
            if (blk.hasAttribute("data-aspect-profiles-sec")) blk.hidden = blk.dataset.autoOn === "0";
            else blk.hidden = false;
            if (secId === "appearance") blk.querySelectorAll("[data-zbg-row]").forEach((r) => { r.hidden = false; });
          } else if (kind === "appearance::bg_zones") {
            blk.hidden = !zoneTarget;
            if (zoneTarget) {
              blk.querySelectorAll("[data-zbg-row]").forEach((r) => { r.hidden = r.dataset.zbgRow !== zoneTarget; });
            }
          } else if (blk.hasAttribute("data-aspect-profiles-sec")) {
            blk.hidden = kind !== leafId || blk.dataset.autoOn === "0";
          } else {
            blk.hidden = kind !== leafId;
          }
        }
      }
    };
    reapplyLeafFilter = () => { if (!searchEl?.value) filterLeafContent(activeLeaf); };

    const syncTreeUi = (leafId) => {
      back.querySelectorAll(".opt-leaf").forEach((b) => b.classList.toggle("on", b.dataset.leaf === leafId));
      back.querySelectorAll(".opt-cat").forEach((catEl) => {
        const isOpen = expandedCats.has(catEl.dataset.cat);
        catEl.classList.toggle("open", isOpen);
        const btn = catEl.querySelector(":scope > [data-cat-toggle]");
        const br = catEl.querySelector(":scope > .opt-branch");
        if (btn) btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        const ch = btn?.querySelector(".opt-chev");
        if (ch) ch.textContent = isOpen ? "⌄" : "›";
        if (br) br.hidden = !isOpen;
      });
    };

    const showLeaf = (leafId) => {
      activeLeaf = leafId;
      const { path, leaf } = findOptionsLeaf(leafId);
      // Strict accordion auto-close: keep ONLY this leaf's exact ancestor path open.
      expandedCats.clear();
      for (const anc of path || []) expandedCats.add(anc.id);
      ensureSection(leaf.sec);
      const crumbs = [...(path || []).map((x) => x.label), leaf.label];
      if (crumbEl) crumbEl.textContent = crumbs.join(" › ");
      if (titleEl) titleEl.textContent = leaf.label;
      for (const [id] of SECTIONS) {
        const el = back.querySelector(`[data-content="${id}"]`);
        if (el) el.hidden = id !== leaf.sec;
      }
      filterLeafContent(leaf.id);
      syncTreeUi(leaf.id);
      body.scrollTop = 0;
    };

    const applySearch = (rawQuery) => {
      const q = String(rawQuery || "").trim().toLowerCase();
      if (!q) {
        back.querySelectorAll(".opt-cat, .opt-leaf").forEach((el) => { el.hidden = false; });
        showLeaf(activeLeaf);
        return;
      }
      const matchedSecs = new Set();
      back.querySelectorAll(".opt-leaf").forEach((b) => {
        const info = findOptionsLeaf(b.dataset.leaf);
        const hay = `${(info.path || []).map((x) => x.label).join(" ")} ${info.leaf?.label || ""} ${info.leaf?.keywords || ""}`.toLowerCase();
        const secEl = back.querySelector(`[data-content="${info.leaf.sec}"]`);
        const domText = secEl ? secEl.textContent.toLowerCase() : "";
        const hit = hay.includes(q) || (info.leaf.sec !== "appearance" && domText.includes(q));
        b.hidden = !hit;
        if (hit) matchedSecs.add(info.leaf.sec);
      });
      // Reveal every ancestor category containing at least one matching visible leaf.
      const cats = [...back.querySelectorAll(".opt-cat")].reverse();
      for (const catEl of cats) {
        const anyHit = [...catEl.querySelectorAll(".opt-leaf")].some((b) => !b.hidden);
        catEl.hidden = !anyHit;
        if (anyHit) {
          expandedCats.add(catEl.dataset.cat);
          const br = catEl.querySelector(":scope > .opt-branch");
          if (br) br.hidden = false;
        }
      }
      if (crumbEl) crumbEl.textContent = "Search Results";
      if (titleEl)
        titleEl.textContent = matchedSecs.size ? `Matches for “${rawQuery.trim()}”` : `No settings matching “${rawQuery.trim()}”`;
      filterLeafContent(null);
      for (const [id] of SECTIONS) {
        const el = back.querySelector(`[data-content="${id}"]`);
        if (!el) continue;
        const show = matchedSecs.has(id);
        el.hidden = !show;
        if (show) ensureSection(id);
      }
      body.scrollTop = 0;
    };

    back.querySelectorAll("[data-cat-toggle]").forEach((btn) => {
      btn.onclick = () => {
        const cid = btn.dataset.catToggle;
        const info = findBranch(cid);
        if (expandedCats.has(cid)) {
          expandedCats.delete(cid);
          // Also close nested descendant branches cleanly.
          const sub = btn.closest(".opt-cat");
          sub?.querySelectorAll(".opt-cat").forEach((d) => expandedCats.delete(d.dataset.cat));
          syncTreeUi(activeLeaf);
        } else if (info) {
          // Accordion auto-close: keep ancestors, open this branch, close siblings/other branches.
          const firstLeaf = walkLeaves(info.node.children)[0]?.node;
          if (firstLeaf) {
            showLeaf(firstLeaf.id);
          } else {
            expandedCats.clear();
            for (const p of info.parentIds) expandedCats.add(p);
            expandedCats.add(cid);
            syncTreeUi(activeLeaf);
          }
        }
      };
    });
    back.querySelectorAll(".opt-leaf").forEach((b) => {
      b.onclick = () => {
        if (searchEl && searchEl.value) {
          searchEl.value = "";
          back.querySelectorAll(".opt-cat, .opt-leaf").forEach((el) => { el.hidden = false; });
        }
        showLeaf(b.dataset.leaf);
      };
    });
    if (searchEl) searchEl.oninput = () => applySearch(searchEl.value);

    showLeaf(activeLeaf);
    try { back.querySelector(".set-close")?.focus({ preventScroll: true }); } catch { /* ignore */ }
  }

  // ==== Close — ask about unsaved changes, stop helpers, put the saved look back ====
  let kbEditor = null;
  let liveSyncPanel = null;
  function closeNow() {
    dismissHosted();
    if (onVoiceModels) { window.removeEventListener("hmd:voiceModels", onVoiceModels); onVoiceModels = null; }
    micTestStop?.();
    micTestStop = null;
    navResizeObs?.disconnect();
    navResizeObs = null;
    clearTimeout(navPinTimer);
    navPinTimer = 0;
    reapplyLeafFilter = null;
    kbEditor?.destroy();
    kbEditor = null;
    liveSyncPanel?.destroy();
    liveSyncPanel = null;
    loadedSections = new Set();
    draft = null;
    initialDraftJson = "";
    back.hidden = true;
    back.innerHTML = "";
    back.onmousedown = null;
    const st = getState().settings || {};
    applyStyle(st.style || "minimal", st.palette || "obsidian");
    if (openerEl && openerEl.isConnected && typeof openerEl.focus === "function") {
      try { openerEl.focus({ preventScroll: true }); } catch { /* opener gone */ }
    }
    openerEl = null;
  }
  async function requestClose() {
    if (closingConfirm) return false;
    if (isDirty() && typeof confirmBox === "function") {
      closingConfirm = true;
      try {
        const ok = await confirmBox({
          title: "Discard unsaved settings?",
          text: "You have unsaved changes in Settings. Discard them and close?",
          ok: "Discard",
          danger: true,
          overlay: true,
        });
        if (!ok) return false;
      } finally { closingConfirm = false; }
    }
    closeNow();
    return true;
  }
  function close({ force = false } = {}) {
    if (force) {
      closeNow();
      return true;
    }
    return requestClose();
  }

  // ==== Render — one branch per page, look and layout first ====
  const num = (k, label, min, max, hint) => `<label class="field">${label}<input type="number" data-safety="${k}" min="${min}" max="${max}" step="1" value="${esc(draft.safety[k])}"><small>${hint}</small></label>`;
  const rerender = (id) => {
    if (!back.querySelector(`[data-content="${id}"]`)) return;
    const prev = section;
    const prevDefer = deferApi;
    section = id;
    deferApi = API_SECTIONS.has(id) && !loadedSections.has(id);
    try {
      render();
    } finally {
      deferApi = prevDefer;
      section = prev;
      reapplyLeafFilter?.();
    }
  };
  const tog = (attr, checked, label, hint) => `<label class="toggle"><span>${label}<small>${hint}</small></span><input type="checkbox" class="sw" ${attr} ${checked ? "checked" : ""}></label>`;

  function render() {
    const c = back.querySelector(`[data-content="${section}"]`);
    const provs = getProviders();
    if (section === "appearance") {
      c.innerHTML = `<div class="set-sec"><h3>UI Style</h3><p class="desc">Switch instantly — the layout transforms live and the choice is remembered.</p>
        <div class="opt-card opt-card-pad"><div class="style-cards">
          <button class="style-card" data-style="minimal"><div class="sc-prev min"><i></i><i></i><i></i></div><b>Minimalist Gen 1 (Default)</b><small>Frameless 3-column layout: sidebar, Queen Bee chat, classic dashboard.</small></button>
          <button class="style-card" data-style="command"><div class="sc-prev cmd"><i></i><i></i><i></i></div><b>Command Center (Gen 2)</b><small>2-column bento layout, top KPI strip, color themes and silk-wave tab transitions.</small></button>
          <button class="style-card" data-style="codex"><div class="sc-prev codex"><i></i><i></i><i></i></div><b>Codex / GPT</b><small>Deep neutral charcoal, blue right-aligned bubbles, round blue send button and an airy centered chat column.</small></button>
          <button class="style-card" data-style="claude"><div class="sc-prev claude"><i></i><i></i><i></i></div><b>Claude Code</b><small>Warm obsidian surfaces, terracotta accent, matte rounded bubbles with big image previews and a rounded composer.</small></button>
        </div></div></div>
        <div class="set-sec"><h3>Color Theme</h3><p class="desc">Accent palette presets across the workspace.</p>
        <div class="opt-card opt-card-pad"><div class="swatches">${PALETTES.map(([id, n, col]) => `<button class="swatch" data-pal="${id}"><i style="background:${col}"></i>${n}</button>`).join("")}</div></div></div>
${customizer ? customizerHtml() : ""}${backgrounds ? backgrounds.settingsHtml() : ""}`;
      if (L && customizer) { // v1.2.3 Wave 2: pane gap / padding / radius / title + top bar height, per layout profile
        const o = L.opts;
        const lim = PROFILE_OPT_LIMITS;
        const typo = [...c.querySelectorAll(".set-sec")].find((x) => x.querySelector("h3")?.textContent.startsWith("Typography"));
        const orng = (k, label, lo, hi, hint, auto = false) => `<label class="field">${label} <b class="rv" data-lov="${k}">${auto && !o[k] ? "auto" : `${o[k]}px`}</b><input type="range" class="rng" data-lopt="${k}" data-auto="${auto ? 1 : ""}" min="${auto ? lo - 1 : lo}" max="${hi}" step="1" value="${auto && !o[k] ? lo - 1 : o[k]}"><small>${hint}</small></label>`;
        typo?.insertAdjacentHTML("beforebegin", `<div class="set-sec"><h3>Panes &amp; Window Chrome</h3><p class="desc">Spacing and shape of the docked panes (saved with the active layout profile <b>${esc(L.layout.active)}</b>).</p><div class="grid3">
          ${orng("gap", "Pane gap", lim.gap[0], lim.gap[1], "0–32 px between panes")}
          ${orng("padding", "Outer layout padding", lim.padding[0], lim.padding[1], "0–32 px around the dock")}
          ${orng("radius", "Pane corner radius", lim.radius[0], lim.radius[1], "0–24 px")}
          ${orng("titleBarH", "Pane title bar height", lim.titleBarH[0], lim.titleBarH[1], "auto or 20–48 px", true)}
          ${orng("topBarH", "Top bar height", lim.topBarH[0], 96, "auto or 36–96 px", true)}</div>
          <div class="opt-card" style="margin-top:12px"><label class="toggle"><span>Edge borders<small>A thin outline around every pane.</small></span><input type="checkbox" class="sw" data-apb="edgeBorders" ${customizer.appearance.edgeBorders ? "checked" : ""}></label>
          <label class="field" data-edge-color-row${customizer.appearance.edgeBorders ? "" : " hidden"}>Border color<span class="key-row"><input type="color" class="clr" data-apc="edgeBorderColor" value="${esc(customizer.appearance.edgeBorderColor || "#3c4043")}"><code data-apv="edgeBorderColor">${esc(customizer.appearance.edgeBorderColor || "theme")}</code><button type="button" class="btn sm" data-apclr="edgeBorderColor">Theme</button></span><small>Empty = follows the color theme</small></label>
          <label class="field" data-win-effect-row>Window effect<select data-apsel="windowEffect">${Object.entries(WINDOW_EFFECT_LABELS).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>Mica / Acrylic backdrop (Windows 11 desktop app; only active when using the default theme background)</small></label></div></div>`);
        c.querySelectorAll("[data-lopt]").forEach((r) => {
          const show = () => {
            const v = Number(r.value);
            const auto = r.dataset.auto && v < Number(r.min) + 1;
            c.querySelector(`[data-lov="${r.dataset.lopt}"]`).textContent = auto ? "auto" : `${v}px`;
            return auto ? 0 : v;
          };
          r.oninput = show;
          r.onchange = () => { L.setOpts({ [r.dataset.lopt]: show() }); };
        });
        c.querySelectorAll("[data-apb]").forEach((i) => (i.onchange = () => {
          customizer.set({ [i.dataset.apb]: i.checked });
          const row = c.querySelector("[data-edge-color-row]");
          if (row && i.dataset.apb === "edgeBorders") row.hidden = !i.checked;
        }));
        c.querySelectorAll("[data-apclr]").forEach((b) => (b.onclick = () => {
          customizer.set({ [b.dataset.apclr]: "" });
          const v = c.querySelector(`[data-apv="${b.dataset.apclr}"]`);
          if (v) v.textContent = "theme";
        }));
      }
      const sync = () => {
        c.querySelectorAll("[data-style]").forEach((b) => b.classList.toggle("on", b.dataset.style === draft.style));
        c.querySelectorAll("[data-pal]").forEach((b) => b.classList.toggle("on", b.dataset.pal === draft.palette));
      };
      c.querySelectorAll("[data-style]").forEach((b) => (b.onclick = async () => { draft.style = b.dataset.style; sync(); applyStyle(draft.style, draft.palette); onStylePicked?.(draft.style); await persist({ style: draft.style }); if (draft) { const snap = JSON.parse(initialDraftJson || "{}"); snap.style = draft.style; initialDraftJson = JSON.stringify(snap); } }));
      c.querySelectorAll("[data-pal]").forEach((b) => (b.onclick = async () => {
        draft.palette = b.dataset.pal;
        sync();
        applyStyle(draft.style, draft.palette);
        await persist({ palette: draft.palette });
        if (draft) {
          const snap = JSON.parse(initialDraftJson || "{}");
          snap.palette = draft.palette;
          initialDraftJson = JSON.stringify(snap);
        }
      }));
      sync();
      if (customizer) wireCustomizer(c);
      if (backgrounds) backgrounds.wireSettings(c, { focus: openOpts.bgFocus || null }); // v1.2.30
    } else if (section === "layout") {
      if (!L) {
        c.innerHTML = "";
        return;
      }
      const lay = L.layout;
      const names = profileNames(lay);
      const o = L.opts;
      const bucket = L.bucket();
      const closed = PANEL_IDS.filter((p) => !listPanels(activeTree(lay)).includes(p));
      const opts = (sel) => names.map((n) => `<option value="${esc(n)}" ${n === sel ? "selected" : ""}>${esc(n)}</option>`).join("");
      c.innerHTML = `<div class="set-sec"><h3>Docking &amp; Auto-Hide</h3><p class="desc">Drag splitters to resize. Every change is saved into the active profile. <b>Alt+L</b> opens the Visual Layout Editor.</p>
        <div class="opt-card">
          ${tog("data-llock", lay.locked, "🔒 Lock Layout", "Hides drag handles and fixes the splitters so nothing moves by accident (also on the top-bar padlock).")}
          ${L.getTopBarAutoHide ? tog("data-ah-topbar", Boolean(L.getTopBarAutoHide()), "Auto-Hide HMD Top Bar", "Collapses the app top bar to a thin top-edge strip (instant greet on Chat, 0.2 s edge hold on Browser).") : ""}
          ${L.getBrowserBarAutoHide ? tog("data-ah-browserbar", Boolean(L.getBrowserBarAutoHide()), "Auto-Hide Browser Bar", "Collapses the docked Browser bar edge(s) so pages go edge-to-edge (0.2 s edge hold to reveal).") : ""}
          ${tog("data-lauto", lay.autoSwitchByAspect, "Auto-switch by window aspect ratio", "Resizing the window or moving it to another monitor switches to the profile saved for that aspect bucket (200 ms debounce).")}
          <label class="field" data-lmargin-row${lay.autoSwitchByAspect ? "" : " hidden"}>Auto-switch damping margin <b class="rv" data-lmv>${o.autoSwitchMargin}%</b><input type="range" class="rng" data-lmargin min="${PROFILE_OPT_LIMITS.autoSwitchMargin[0]}" max="${PROFILE_OPT_LIMITS.autoSwitchMargin[1]}" step="1" value="${o.autoSwitchMargin}"><small>Stops flip-flopping near a window ratio boundary.</small></label>
        </div></div>
        <div class="set-sec" data-aspect-profiles-sec data-auto-on="${lay.autoSwitchByAspect ? "1" : "0"}"${lay.autoSwitchByAspect ? "" : " hidden"}><h3>Aspect-Ratio Profiles</h3><p class="desc">Current window: <b>${esc(ASPECT_LABELS[bucket])}</b>.</p>
          <div class="grid5">${ASPECT_BUCKETS.map((b) => `<label class="field${b === bucket ? " cur" : ""}">${esc(ASPECT_LABELS[b])}<select data-abucket="${b}">${opts(lay.aspectProfiles[b])}</select><small>${BUCKET_HINT[b]}${b === bucket ? " · current" : ""}</small></label>`).join("")}</div></div>
        <div class="set-sec"><h3>Saved Profiles</h3>
        <div class="opt-card opt-card-pad">
        <div class="prof-list">${names.map((n) => `<div class="prof-row${n === lay.active ? " on" : ""}" data-prow="${esc(n)}"><span class="pn">${n === lay.active ? "● " : ""}${esc(n)}</span><span class="muted pk">${isBuiltinProfile(n) ? (lay.profiles[n] ? "built-in · edited" : "built-in") : "custom"}</span>
          <button class="btn sm" data-puse="${esc(n)}" ${n === lay.active ? "disabled" : ""}>Use</button><button class="btn sm" data-pdup="${esc(n)}" title="Copy this profile (with its options)">Duplicate</button><button class="btn sm" data-pexp1="${esc(n)}" title="Export only this profile">Export</button><button class="btn sm" data-pren="${esc(n)}" title="${isBuiltinProfile(n) ? "Built-ins stay available: the renamed version is saved as a copy" : "Rename"}">Rename</button><button class="btn sm" data-pdel="${esc(n)}" ${isBuiltinProfile(n) && !lay.profiles[n] ? "disabled" : ""}>${isBuiltinProfile(n) ? "Reset" : "Delete"}</button></div>`).join("")}</div>
        <div class="key-row" style="margin-top:10px"><input type="text" data-pnew maxlength="48" placeholder="New profile name (saves the current layout)"><button class="btn sm primary" data-psave>+ Save Profile</button><button class="btn sm" data-pexport>Export all</button><button class="btn sm" data-pimport>Import JSON…</button><button class="btn sm danger" data-prestore title="Back to the built-in profiles, aspect mapping and options">Restore all defaults</button></div>
        ${closed.length ? `<p class="desc" style="margin-top:12px">Closed panels: ${closed.map((p) => `<button class="btn sm" data-preopen="${p}">+ ${esc(PANEL_TITLES[p])}</button>`).join(" ")}</p>` : ""}</div></div>
        <div class="set-sec"><h3>Panels <span class="muted" style="font-weight:400">· ${esc(lay.active)}</span></h3><p class="desc">Per-panel settings of the active profile. Minimum sizes stop a splitter from squeezing a pane (empty = default).</p>
          <div class="opt-card opt-card-pad"><div class="ptable" role="table"><div class="ptr pth" role="row"><span>Panel</span><span>Visible</span><span>Collapsed</span><span>Icons only / Rail</span><span>Min width</span><span>Min height</span></div>${panelRows()}</div>
          <div class="key-row" style="margin-top:10px"><button class="btn sm" data-zoomreset>Reset all pane zoom</button><span class="muted">Ctrl+wheel or Ctrl+= / Ctrl+- / Ctrl+0 zoom the pane under the mouse.</span></div></div></div>
        <div class="set-sec"><h3>Arrangement</h3><p class="desc">The split tree of <b>${esc(lay.active)}</b>: rows split left → right, columns top → bottom.</p>
          <div class="opt-card opt-card-pad"><div class="atree">${treeHtml(L.tree || activeTree(lay), [])}</div>
          <div class="key-row" style="margin-top:10px"><button class="btn sm" data-amirror>⇋ Mirror left / right</button><button class="btn sm" data-areset>↺ Reset this profile</button><button class="btn sm primary" data-aeditor>✎ Visual Layout Editor</button><label class="field inline">Snap<select data-asnap>${SNAP_STEPS.map((v) => `<option value="${v}" ${v === o.snapPct ? "selected" : ""}>${v ? `${v}%` : "Off"}</option>`).join("")}</select></label></div></div></div>`;
      const again = () => {
        rerender("layout");
        rerender("appearance");
      };
      c.querySelectorAll("[data-abucket]").forEach((sel) => (sel.onchange = () => {
        L.setBucket(sel.dataset.abucket, sel.value);
        rerender("layout");
      }));
      c.querySelector("[data-llock]").onchange = (e) => {
        L.setLocked(e.target.checked);
        again();
      };
      c.querySelector("[data-lauto]").onchange = (e) => {
        L.setAuto(e.target.checked);
        again();
      };
      const ahTop = c.querySelector("[data-ah-topbar]");
      if (ahTop) ahTop.onchange = (e) => { L.setTopBarAutoHide?.(e.target.checked); };
      const ahBr = c.querySelector("[data-ah-browserbar]");
      if (ahBr) ahBr.onchange = (e) => { L.setBrowserBarAutoHide?.(e.target.checked); };
      const mg = c.querySelector("[data-lmargin]"); mg.oninput = () => { c.querySelector("[data-lmv]").textContent = `${mg.value}%`; }; mg.onchange = () => { L.setMargin(Number(mg.value)); };
      const safe = (fn) => () => {
        try {
          fn();
          again();
        } catch (err) {
          toast(err.message, { error: true });
        }
      };
      c.querySelectorAll("[data-puse]").forEach((b) => (b.onclick = safe(() => L.switchProfile(b.dataset.puse))));
      c.querySelectorAll("[data-pdel]").forEach((b) => (b.onclick = safe(() => L.remove(b.dataset.pdel))));
      c.querySelectorAll("[data-pdup]").forEach((b) => (b.onclick = safe(() => L.duplicate(b.dataset.pdup))));
      c.querySelectorAll("[data-pexp1]").forEach((b) => (b.onclick = () => L.exportOne(b.dataset.pexp1)));
      c.querySelectorAll("[data-pren]").forEach((b) => (b.onclick = () => {
        const row = b.closest(".prof-row");
        const from = b.dataset.pren;
        const builtin = isBuiltinProfile(from);
        row.innerHTML = `<input type="text" class="pren-in" maxlength="48" value="${esc(builtin ? `${from} (mine)` : from)}"><button class="btn sm primary">${builtin ? "Save as copy" : "Rename"}</button><button class="btn sm">Cancel</button>`;
        const [inp, ok, cancel] = row.children;
        inp.focus();
        inp.select();
        const go = () => { try { if (builtin) L.renameBuiltin(from, inp.value); else L.rename(from, inp.value); again(); } catch (err) { toast(err.message, { error: true }); } };
        ok.onclick = go; cancel.onclick = again; inp.onkeydown = (ev) => { if (ev.key === "Enter") go(); if (ev.key === "Escape") { ev.stopPropagation(); again(); } };
      }));
      c.querySelector("[data-psave]").onclick = () => {
        try {
          L.saveAs(c.querySelector("[data-pnew]").value);
          again();
        } catch (err) {
          toast(err.message, { error: true });
        }
      };
      c.querySelector("[data-pexport]").onclick = () => L.exportJson();
      c.querySelector("[data-pimport]").onclick = () => L.importJson();
      c.querySelector("[data-prestore]").onclick = () => {
        const b = c.querySelector("[data-prestore]");
        if (b.dataset.armed !== "1") { b.dataset.armed = "1"; b.textContent = "Click again to restore everything"; setTimeout(() => { if (b.isConnected) { b.dataset.armed = ""; b.textContent = "Restore all defaults"; } }, 3000); return; }
        safe(() => L.restoreAll())();
      };
      c.querySelectorAll("[data-preopen]").forEach((b) => (b.onclick = safe(() => L.reopen(b.dataset.preopen))));
      // per-panel table
      c.querySelectorAll("[data-pvis]").forEach((i) => (i.onchange = safe(() => L.setPanelVisible(i.dataset.pvis, i.checked))));
      c.querySelectorAll("[data-pcol]").forEach((i) => (i.onchange = safe(() => L.setCollapsed(i.dataset.pcol, i.checked))));
      c.querySelectorAll("[data-prail]").forEach((sel) => (sel.onchange = safe(() => L.setRail(sel.dataset.prail, sel.value))));
      c.querySelectorAll("[data-pmin]").forEach((i) => (i.onchange = () => {
        const [id, ax] = i.dataset.pmin.split(":");
        const v = i.value === "" ? 0 : Number(i.value);
        const lim = PROFILE_OPT_LIMITS[ax === "w" ? "minW" : "minH"];
        if (v && (!Number.isInteger(v) || v < lim[0] || v > lim[1])) {
          toast(`Min ${ax === "w" ? "width" : "height"} must be ${lim[0]}–${lim[1]} px`, { error: true });
          return;
        }
        L.setMin(id, ax, v);
      }));
      c.querySelector("[data-zoomreset]").onclick = () => L.resetZoom();
      // arrangement tree
      c.querySelectorAll("[data-amove]").forEach((b) => (b.onclick = safe(() => { const [path, d] = JSON.parse(b.dataset.amove); L.moveChild(path, d); })));
      c.querySelector("[data-amirror]").onclick = safe(() => L.mirror());
      c.querySelector("[data-areset]").onclick = () => L.resetActive();
      c.querySelector("[data-aeditor]").onclick = () => {
        closeNow();
        L.openEditor();
      };
      c.querySelector("[data-asnap]").onchange = (e) => { L.setOpts({ snapPct: Number(e.target.value) }); };
    } else if (section === "keybinds") {
      if (!keybinds) {
        c.innerHTML = "";
        return;
      }
      kbEditor?.destroy();
      kbEditor = createKeybindsEditor(c, { getRows: keybinds.getRows, setRows: keybinds.setRows, toast });
    } else if (section === "window") {
      const st = getState().settings || {};
      const shell = Boolean(windowCtl?.inShell?.());
      const chatDirs = st.chatImportDirs && typeof st.chatImportDirs === "object" ? st.chatImportDirs : {};
      c.innerHTML = `<div class="set-sec"><h3>Window, Tray &amp; Startup</h3><p class="desc">${shell ? "Applies immediately." : "These switches take effect in the Hivemind Desktop app (this is a browser tab)."}</p>
        <div class="opt-card">
          ${tog('data-wflag="closeToTray"', st.closeToTray !== false, "Close to system tray", "The × button (and Alt+F4) hides Hivemind into the tray next to the clock — your bees keep working.")}
          ${tog('data-wflag="trayNotifications"', st.trayNotifications !== false, "Tray / desktop notifications", "A quiet Windows notification when a worker finishes, fails or needs your approval.")}
          ${tog('data-wflag="startWithWindows"', Boolean(st.startWithWindows), "Start with Windows", "Launch Hivemind Desktop when you sign in.")}
          ${tog('data-wflag="hardwareAcceleration"', st.hardwareAcceleration !== false, "Hardware acceleration", "Use your GPU for smooth animations and video (restart to apply).")}
        </div>
        <div class="key-row" style="margin-top:10px"><button type="button" class="btn sm" data-wsetup>✦ Run First-Time Setup</button><button type="button" class="btn sm" data-wtour>▶ Replay Quick Tour</button><button type="button" class="btn sm danger" data-wquit>⏻ Exit Hivemind Desktop</button></div></div>
        <div class="set-sec" data-spelling-sec><h3>Typing &amp; Spelling</h3>
          <div class="opt-card">
            ${tog("data-spell-check", st.spellCheck !== false, "Underline misspelled words", "Red wavy underlines in the chat boxes. Right-click a word for suggestions, Add to dictionary or Ignore.")}
            ${tog("data-spell-autocorrect", st.spellAutoCorrect !== false, "Live spelling auto-correct in the chat box", "Fixes clear everyday typos when you press space, punctuation or Enter. Press Ctrl+Z or Backspace to undo.")}
            <div class="opt-row" data-spell-dict-row${(st.spellDictionary || []).length ? "" : " hidden"}><div class="opt-row-info"><span class="opt-row-title">Personal dictionary</span><span class="opt-row-hint" data-spell-dict-count>${(st.spellDictionary || []).length} custom word${(st.spellDictionary || []).length === 1 ? "" : "s"} in personal dictionary</span></div><div class="opt-row-ctl"><button type="button" class="btn sm ghost" data-spell-dict-clear ${(st.spellDictionary || []).length ? "" : "disabled"}>Clear dictionary</button></div></div>
            ${learnedCorrectionsHtml(st.spellLearned)}
          </div></div>
        <div class="set-sec" data-links-sec><h3>Chat Links</h3><p class="desc">What a left-click on a link in a chat opens, per file type. Right-click a link for every other action.</p>
          <div class="opt-card">${LINK_CLICK_TYPES.map((t) => `<div class="opt-row"><div class="opt-row-info"><span class="opt-row-title">${esc(LINK_CLICK_TYPE_LABELS[t])}</span><span class="opt-row-hint">${esc(LINK_CLICK_TYPE_HINTS[t])}</span></div><div class="opt-row-ctl"><select data-link-click="${t}" aria-label="${esc(LINK_CLICK_TYPE_LABELS[t])} click action">${LINK_CLICK_OPTIONS[t].map((a) => `<option value="${a}"${a === linkClickAction(st, t) ? " selected" : ""}>${esc(LINK_CLICK_ACTION_LABELS[a])}</option>`).join("")}</select></div></div>`).join("")}</div></div>
        <div class="set-sec" data-livesync><h3>Live Folder Sync</h3><p class="desc">Imported Claude Code, Codex and Antigravity chats stay up to date automatically without overwriting your edits here.</p><div class="opt-card opt-card-pad"><div data-ls-host></div></div></div>
        <div class="set-sec" data-chatdirs><h3>Chat Import Folders</h3><p class="desc">Optional extra folders scanned by Import Chats (read-only). Leave empty to use defaults.</p>
          <div class="grid2">${CHAT_IMPORT_SOURCES.map(([k, label, hint]) => `<label class="field">${esc(label)}<input type="text" data-chatdir="${k}" spellcheck="false" autocomplete="off" maxlength="1024" placeholder="${esc(hint)}" value="${esc(chatDirs[k] || "")}"><small>Default: ${esc(hint)}</small></label>`).join("")}</div>
          <div class="key-row" style="margin-top:8px"><button type="button" class="btn sm" data-chatdirs-save>Save folders</button><span class="muted" data-chatdirs-msg></span></div></div>`;
      c.querySelector("[data-wtour]").onclick = () => { closeNow(); tour?.replay(); };
      c.querySelector("[data-wsetup]").onclick = () => { closeNow(); setup?.run(); }; // v1.3.18
      if (!deferApi) {
        liveSyncPanel?.destroy();
        liveSyncPanel = mountLiveSyncPanel(c.querySelector("[data-ls-host]"), { api, apiPatch, toast, pickFolder, onChange: () => onSaved?.() });
      }
      c.querySelector("[data-chatdirs-save]").onclick = async () => {
        const m = c.querySelector("[data-chatdirs-msg]");
        const dirs = Object.fromEntries([...c.querySelectorAll("[data-chatdir]")].map((i) => [i.dataset.chatdir, i.value.trim()]));
        try {
          const s2 = await api("/api/settings", { chatImportDirs: dirs });
          const saved = s2?.chatImportDirs || dirs;
          c.querySelectorAll("[data-chatdir]").forEach((i) => { i.value = saved[i.dataset.chatdir] || ""; });
          m.textContent = "Saved — used by the next Import Chats scan";
          m.className = "muted ok";
          onSaved?.();
        } catch (e) {
          m.textContent = e.message;
          m.className = "muted err";
        }
      };
      c.querySelectorAll("[data-wflag]").forEach((i) => (i.onchange = async () => {
        const ok = await windowCtl?.setFlag(i.dataset.wflag, i.checked);
        if (ok === false) i.checked = !i.checked;
      }));
      c.querySelectorAll("[data-link-click]").forEach((sel) => (sel.onchange = async () => { // v2.3 Chat Links (validated server-side)
        const prev = linkClickAction(getState().settings || {}, sel.dataset.linkClick);
        try {
          const saved = await api("/api/settings", { linkClick: { [sel.dataset.linkClick]: sel.value } });
          const cur = getState();
          if (cur && saved && typeof saved === "object") cur.settings = saved;
          onSaved?.();
        } catch (err) {
          sel.value = prev;
          toast(err.message, { error: true });
        }
      }));
      c.querySelector("[data-spell-check]").onchange = async (e) => {
        try {
          const saved = await api("/api/settings", { spellCheck: e.target.checked });
          const cur = getState();
          if (cur && saved && typeof saved === "object") cur.settings = saved;
          onSaved?.();
        } catch (err) {
          e.target.checked = !e.target.checked;
          toast(err.message, { error: true });
        }
      };
      c.querySelector("[data-spell-autocorrect]").onchange = async (e) => {
        try {
          const saved = await api("/api/settings", { spellAutoCorrect: e.target.checked });
          const cur = getState();
          if (cur && saved && typeof saved === "object") cur.settings = saved;
          onSaved?.();
        } catch (err) {
          e.target.checked = !e.target.checked;
          toast(err.message, { error: true });
        }
      };
      c.querySelector("[data-spell-dict-clear]").onclick = async () => {
        try {
          const saved = await api("/api/settings", { spellDictionary: [] });
          const cur = getState();
          if (cur && saved && typeof saved === "object") cur.settings = saved;
          rerender("window");
          onSaved?.();
        } catch (err) { toast(err.message, { error: true }); }
      };
      wireLearnedCorrections(c, {
        save: (patch) => api("/api/settings", patch),
        onSaved: (saved) => {
          const cur = getState();
          if (cur && saved && typeof saved === "object") cur.settings = saved;
          rerender("window");
          onSaved?.();
        },
        onError: (err) => toast(err.message, { error: true }),
      });
      c.querySelector("[data-wquit]").onclick = () => windowCtl?.quit();
      if (!deferApi && shell) windowCtl.getStartWithWindows().then((on) => {
        const i = c.querySelector('[data-wflag="startWithWindows"]');
        if (i && typeof on === "boolean") i.checked = on;
      }).catch(() => {});
    } else if (section === "safety") {
      const localOpts = localModelOptions(provs);
      c.innerHTML = `<div class="set-sec" data-subpage="workers"><h3>Account Safety Guards</h3><p class="desc">Enforced in code before every dispatch. Changes apply immediately after saving.</p>
        <div class="grid2">
          ${num("maxParallelWorkers", "Max parallel workers", 1, 12, "1–12 · default 6 (Full Tilt never exceeds this)")}
          ${num("localMaxConcurrent", "Local model concurrency", 1, 4, "1–4 · default 1 (protects VRAM / RAM)")}
          ${num("claudeMaxConcurrent", "Claude CLI max concurrent", 1, 10, "1–10 · default 3 on consumer login")}
          ${num("claudeCooldownSec", "Claude CLI cooldown (seconds)", 0, 120, "0–120 · default 5 between headless runs")}
        </div></div>
        <div class="set-sec" data-subpage="workers"><h3 data-stall-guard>Hang Watchdog</h3><p class="desc">Stops a stuck run automatically: one that goes silent, only waits on a hung command, or runs past its time limit. Time the PC sleeps does not count. Direct chats have no time limit. 0 turns a setting off.</p>
        <div class="grid2">
          ${num("workerStallSec", "Worker Hang Watchdog (seconds)", 0, 3600, "0 = off, or 60–3600 · default 360")}
          ${num("queenStallSec", "Queen Hang Watchdog (seconds)", 0, 1800, "0 = off, or 60–1800 · default 240")}
          ${num("workerMaxSec", "Worker Time Limit (seconds)", 0, 14400, "0 = off, or 300–14400 · default 1800 · heavy bees get twice as long, 14400 (4 hours) at most")}
          ${num("queenMaxSec", "Queen, Lead & Council Time Limit (seconds)", 0, 7200, "0 = off, or 180–7200 · default 900")}
        </div></div>
        <div class="set-sec" data-subpage="approvals"><h3>Permissions &amp; Approvals</h3>
        <div class="opt-card">
          <label class="field">Default conversation permissions<select data-permission-default>${[["turbo","Turbo"],["review","Request Review"],["readonly","Read-Only"]].map(([id,label]) => `<option value="${id}" ${draft.safety.defaultPermissionMode === id ? "selected" : ""}>${label}</option>`).join("")}</select></label>
          ${tog('data-safety-b="claudeApiKeyMode"', draft.safety.claudeApiKeyMode, "Anthropic API key mode", "Use your Anthropic key (saved encrypted under Voice & Dictation, or ANTHROPIC_API_KEY) for headless loops.")}
          ${tog('data-safety-b="preferSafePoolsForLoops"', draft.safety.preferSafePoolsForLoops, "Prefer safe pools for loops", "Off by default so Model Controls order is always followed. Turn on to rank your Anthropic Claude account behind other seats during automatic follow-up loops.")}
        </div></div>
        <div class="set-sec" data-subpage="workers"><h3>Worktrees &amp; Local Model</h3>
        <div class="opt-card">
          ${tog('data-safety-b="useGitWorktrees"', draft.safety.useGitWorktrees !== false, "Isolated git worktrees for parallel bees", "Parallel writable bees work in their own branch worktree so they never overwrite each other.")}
          <label class="field" data-localmodel-row${localOpts ? "" : " hidden"}>Local model<select data-localmodel><option value="">Auto-pick (smallest chat model)</option>${localOpts}</select><small>Discovered from Ollama / LM Studio.</small></label>
        </div></div>
        <div data-abp-slot>${browserPermissionsHtml(getState()?.settings?.browserApprovals, esc)}</div>`;
      wireBrowserPermissions(c.querySelector("[data-abp-slot]"));
      c.querySelector("[data-permission-default]").onchange = e => {
        draft.safety.defaultPermissionMode = e.target.value;
      };
      c.querySelectorAll("[data-safety]").forEach((i) => (i.oninput = () => {
        draft.safety[i.dataset.safety] = Number(i.value);
      }));
      c.querySelectorAll("[data-safety-b]").forEach((i) => (i.onchange = () => {
        draft.safety[i.dataset.safetyB] = i.checked;
        if (i.dataset.safetyB === "claudeApiKeyMode") rerender("voice");
      }));
      const sel = c.querySelector("[data-localmodel]");
      sel.value = draft.localModel;
      sel.onchange = () => { draft.localModel = sel.value; };
    } else if (section === "hardware") {
      c.innerHTML = `<div class="set-sec"><h3>Hardware &amp; Anti-Lockup Guards</h3><p class="desc">Detected once at startup (generic specs only). Checked in code before every worker start; live CPU / RAM / GPU / VRAM is also given to Queen Bee before each dispatch.</p>
        <div class="hw-specs" data-hw><div class="hw-spec">Detecting…</div></div>
        <div class="grid2">
          ${num("minFreeRamGb", "Min free RAM (GB)", 2, 32, "2–32 · default 6 — new workers queue below this")}
          ${num("maxCpuPct", "Max CPU load (%)", 50, 100, "50–100 · default 95 — holds back heavy build / test bees · 100 = off")}
          ${num("maxGpuPct", "Max GPU load (%)", 50, 100, "50–100 · default 85 — GPU-heavy jobs &amp; local models only")}
          ${num("maxVramPct", "Max VRAM use (%)", 50, 100, "50–100 · default 85 — GPU-heavy jobs &amp; local models only")}
        </div>
        <p class="desc hw-gpu-note" data-gpu-note>GPU / VRAM limits apply only to GPU-heavy jobs (Unreal / UE5 cooks, Blender, Ollama / LM Studio and other local LLMs, CUDA / ROCm / PyTorch training, ComfyUI / Stable Diffusion, NVENC / AMF encodes) and local models, so a game holding your GPU never pauses coding, build or test bees. CPU-heavy builds and tests keep the RAM and CPU guards.</p>
        <div class="opt-card" style="margin-top:12px">
          ${tog('data-safety-b="singleHeavyTask"', draft.safety.singleHeavyTask !== false, "Single heavy task", "Only one heavy build / engine / GPU task at a time, so overlapping heavy jobs cannot lock up the machine.")}
        </div></div>`;
      c.querySelectorAll("[data-safety]").forEach((i) => (i.oninput = () => {
        draft.safety[i.dataset.safety] = Number(i.value);
      }));
      c.querySelectorAll("[data-safety-b]").forEach((i) => (i.onchange = () => {
        draft.safety[i.dataset.safetyB] = i.checked;
      }));
      if (!deferApi) api("/api/hardware").then((hw) => {
        const box = c.querySelector("[data-hw]");
        if (!box) return;
        const sp = hw.specs || {};
        const l = hw.live || {};
        const f = (v, u = "%") => (v == null ? "n/a" : `${Math.round(v * 10) / 10}${u}`);
        box.innerHTML = [
          ["CPU", sp.cpuModel || "Unknown", `${sp.cpuCores ?? "?"} threads · ${f(l.cpuPct)} now`],
          ["RAM", f(sp.totalRamGb ?? l.ramTotalGb, " GB"), `${f(l.freeRamGb, " GB")} free · ${f(l.ramPct)} used`],
          ["GPU", sp.gpuModel || "Not detected", `${f(l.gpuPct)} load${l.gpuSource ? "" : " (live when metrics are on)"}`],
          ["VRAM", f(sp.vramTotalGb, " GB"), `${f(l.vramPct)} used`],
        ].map(([k, v, sub]) => `<div class="hw-spec">${esc(k)}<b title="${esc(v)}">${esc(v)}</b><span>${esc(sub)}</span></div>`).join("");
      }).catch(() => {
        const box = c.querySelector("[data-hw]");
        if (box) box.innerHTML = `<div class="hw-spec">Hardware info unavailable</div>`;
      });
    } else if (section === "clis") {
      const clis = provs?.clis || {};
      c.innerHTML = `<div class="set-sec"><h3>CLI Path Overrides</h3><p class="desc">Leave empty to auto-discover. Only official, unmodified CLI binaries are launched. <button type="button" class="btn sm ghost" data-goto-cli-updates>CLI &amp; Model Updates →</button></p>
        <div class="grid2">${CLIS.map((k) => `<label class="field">${k}<input type="text" data-cli="${k}" placeholder="${esc(clis[k]?.found ? "auto-discovered" : "not found — set a path")}" value="${esc(draft.cliOverrides[k] || "")}"><small>${clis[k]?.found ? `found · ${esc(clis[k].status || clis[k].source || "")}${clis[k].version ? ` · v${esc(clis[k].version)}` : ""}` : "not installed"}</small></label>`).join("")}</div></div>
        <div class="set-sec"><h3>Local model servers</h3><p class="desc">${(provs?.localModels || []).map((l) => `${esc(longName(l.providerId))}: ${l.available ? `${l.models.length} model(s)` : "offline"}`).join(" · ") || "No local servers detected."}</p></div>
        ${modelsSection(provs)}
        <div data-v2o-host="accounts"></div>`;
      c.querySelectorAll("[data-cli]").forEach((i) => (i.oninput = () => { draft.cliOverrides[i.dataset.cli] = i.value.trim(); }));
      c.querySelectorAll("[data-planlabel]").forEach((i) => (i.oninput = () => { const k = i.dataset.planlabel; const v = i.value.trim(); if (v) draft.planLabels[k] = v.slice(0, 40); else delete draft.planLabels[k]; }));
      c.querySelectorAll("[data-modelpin]").forEach((sel) => (sel.onchange = () => { const k = sel.dataset.modelpin; if (sel.value) draft.modelPins[k] = sel.value; else delete draft.modelPins[k]; }));
      if (!deferApi) mountV2OptionsPanel(c.querySelector('[data-v2o-host="accounts"]'), { api, toast, esc, cards: ["accounts"] });
      // wired after the accounts mount so the clis section stays compact (v2.5.0 quick link to CLI & Model Updates)
      c.querySelectorAll("[data-models-refresh]").forEach((b) => (b.onclick = () => onUpdateModels()));
      c.querySelectorAll("[data-goto-cli-updates]").forEach((b) => (b.onclick = () => back.querySelector('.opt-leaf[data-leaf="cli_updates"]')?.click())); // v2.5.0 quick link
    } else if (section === "cli_updates") {
      // v2.5.0 Wave 3: installed CLIs (Native / npm), Update Now, per-CLI resolved models + Upgrade, 3 toggles (in-modal DOM only)
      if (deferApi) c.innerHTML = cliUpdatesHtml(null);
      else renderCliUpdates(c, { api, toast, onPinUpgraded: syncUpgradedPin });
    } else if (section === "local_image") { // v2.8.4 (WRK-25): saves at once; opening it never starts the generator
      if (deferApi) c.innerHTML = "";
      else mountLocalImagePanel(c, { api, toast, esc, pickFolder, settings: getState().settings || {}, onSettings: (saved) => {
        const cur = getState();
        if (cur && saved && typeof saved === "object") cur.settings = saved;
      } });
    } else if (section === "rules") {
      // ==== Pages: rules, extensions, AI Head, council and model routing ====
      // v1.2.15 Global User Rules: <dataDir>/rules.md (Queen Bee + every bee follow it). Saves immediately.
      c.innerHTML = `<div class="set-sec rules-sec"><h3>User Rules</h3><p class="desc">Your global rules for Queen Bee and every bee: writing style, honesty, question gates, safety. Stored only on this PC in <code data-rules-path>rules.md</code> and sent with every fresh Queen session (and again only when they change).</p>
        <textarea class="rules-ta" data-rules-ta rows="12" spellcheck="false" aria-label="Hivemind Desktop global rules" placeholder="# My rules&#10;- Prefer short bullet points.&#10;- Explain risks before refactoring."></textarea>
        <div class="rules-row"><button type="button" class="btn sm primary" data-rules-save>Save rules</button><button type="button" class="btn sm" data-rules-import>Import from Antigravity / Claude / Codex</button><span class="rules-msg" data-rules-msg>Loading…</span></div>
        <p class="desc rules-src" data-rules-src></p></div>`;
      const ta = c.querySelector("[data-rules-ta]");
      const msg = c.querySelector("[data-rules-msg]");
      const show = (r) => {
        if (typeof r.text === "string") ta.value = r.text;
        if (r.path) c.querySelector("[data-rules-path]").textContent = r.path;
        const src = (r.sources || []).map((x) => `${esc(x.label)}: ${x.exists ? "found" : "not found"}`).join(" · ");
        const act = r.active ? ` · Active now: ${r.active.files.length} rule file(s), ${r.active.chars} chars${r.active.truncated ? " (capped)" : ""}` : "";
        c.querySelector("[data-rules-src]").innerHTML = (src ? `Import sources (read-only): ${src}${esc(act)}` : esc(act)) + rulesTruncatedBadgeHtml(r.active, esc);
      };
      if (!deferApi) api("/api/rules/global").then((r) => {
        show(r);
        msg.textContent = "";
      }).catch((e) => { msg.textContent = e.message; });
      else msg.textContent = "";
      c.querySelector("[data-rules-save]").onclick = async () => {
        msg.textContent = "Saving…";
        try { const r = await apiPut("/api/rules/global", { text: ta.value }); show(r); msg.textContent = "Saved"; toast("User rules saved"); } catch (e) { msg.textContent = e.message; toast(e.message, { error: true }); }
      };
      c.querySelector("[data-rules-import]").onclick = async () => {
        msg.textContent = "Importing…";
        try {
          if (ta.value.trim())
            await apiPut("/api/rules/global", { text: ta.value }); // keep unsaved edits before merging
          const r = await api("/api/rules/import", { sources: ["antigravity", "claude-code", "codex"] });
          show(r);
          msg.textContent = r.added ? `Imported ${r.added} new section(s)` : "Nothing new to import";
          api("/api/rules/global").then(show).catch(() => {});
        } catch (e) {
          msg.textContent = e.message;
          toast(e.message, { error: true });
        }
      };
    } else if (section === "extensions") {
      // v1.2 Plugins, Skills, MCP & Cross-CLI Bridges + Local Plugins card (proper home under AI Models & Routing)
      // v2.5.0 Wave 3: the unified Plugins & Skills storefront; its Installed tab hosts [data-v2o-host="plugins"] (Local v2)
      c.innerHTML = `<div data-ext-main></div>`;
      renderExtensions(c.querySelector("[data-ext-main]"), { api, apiDelete, toast, onChanged: onExtensions });
      if (!deferApi) mountV2OptionsPanel(c.querySelector('[data-v2o-host="plugins"]'), { api, toast, esc, cards: ["plugins"] });
    } else if (section === "ai_head") {
      // v2.1.0: AI Head lives cleanly under Appearance › AI Head
      c.innerHTML = `<div data-v2o-host="ai_head"></div>`;
      mountV2OptionsPanel(c.querySelector('[data-v2o-host="ai_head"]'), { api, toast, esc, cards: ["ai_head"] });
    } else if (section === "workflows") {
      // v2.1.0: Saved Workflows lives cleanly under AI Models & Routing › Saved Workflows
      c.innerHTML = `<div data-v2o-host="workflows"></div>`;
      if (!deferApi)
        mountV2OptionsPanel(c.querySelector('[data-v2o-host="workflows"]'), { api, toast, esc, cards: ["workflows"] });
    } else if (section === "remote_companion") {
      // v2.1.0: Remote Companion lives cleanly under General › Remote Companion
      c.innerHTML = `<div data-v2o-host="remote"></div>`;
      if (!deferApi)
        mountV2OptionsPanel(c.querySelector('[data-v2o-host="remote"]'), { api, toast, esc, cards: ["remote"] });
    } else if (section === "council") {
      const ids = (provs?.providers || []).map((p) => p.id);
      const seatToggle = (list, id) => `<label class="toggle"><span><span style="color:${esc(providerColor(id))}">●</span> ${esc(longName(id))}<small>${esc((provs?.providers || []).find((p) => p.id === id)?.available ? "available" : "not installed")}</small></span><input type="checkbox" class="sw" data-${list}="${esc(id)}" ${draft.council[list].includes(id) ? "checked" : ""}></label>`;
      c.innerHTML = `<div class="set-sec"><h3>Review Council seats</h3><p class="desc">Models that independently score finished work.</p><div class="opt-card">${ids.map((id) => seatToggle("seats", id)).join("")}</div></div>
        <div class="set-sec"><h3>Quick Decision seats</h3><p class="desc">Fast single-seat checks used for small changes.</p><div class="opt-card">${ids.map((id) => seatToggle("quick", id)).join("")}</div></div>`;
      for (const list of ["seats", "quick"]) c.querySelectorAll(`[data-${list}]`).forEach((i) => (i.onchange = () => {
        const id = i.getAttribute(`data-${list}`);
        draft.council[list] = i.checked ? [...new Set([...draft.council[list], id])] : draft.council[list].filter((x) => x !== id);
      }));
    } else if (section === "routing") {
      // v1.2.18 Wave 4: Smart Capability Routing toggle + the "Remember my choice" defaults (each change saves at once)
      const s = getState().settings || {};
      const rows = capabilityDefaultsRows(s.capabilityDefaults);
      const list = rows.length
        ? `<div class="cap-rows">${rows.map((r) => `<div class="cap-row" data-cap-default="${esc(r.capability)}"><span class="cap-row-t"><b>${esc(r.label)}</b> → ${esc(r.optionLabel)}</span><button type="button" class="btn sm" data-cap-reset="${esc(r.capability)}">Reset</button></div>`).join("")}</div>${rows.length >= 2 ? `<div class="key-row" style="margin-top:8px"><button type="button" class="btn sm ghost" data-cap-clear>Clear all</button></div>` : ""}`
        : `<p class="desc" data-cap-none>No remembered choices yet — tick “Remember my choice” on a model picker card to add one.</p>`;
      const smartOn = s.smartRouting !== false;
      c.innerHTML = `<div class="set-sec" data-routing-sec><h3>Smart Capability Routing</h3><p class="desc">Messages needing CLI-only tools go straight to a capable model (respecting pace and SAVE locks).</p>
        <div class="opt-card">
          ${tog("data-smartrouting", smartOn, "Smart capability routing (auto-route CLI-only tools &amp; prompt when multiple models fit)", "Off: every message goes to Queen Bee (or the pinned model) as before.")}
          ${tog("data-promptsuggestions", s.promptSuggestions !== false, "Tab-to-accept next prompt suggestions (zero extra AI calls)", "Queen Bee and Direct models end each reply with a hidden likely next prompt — press Tab to use it.")}
        </div>
        <div data-cap-block${smartOn ? "" : " hidden"}><h3 style="margin-top:14px">Remembered choices</h3><div class="opt-card opt-card-pad">${list}</div></div></div>
        ${modelMatchingHtml(s)}
        ${coordinatorRoutingHtml(s, getState().modelCatalog)}
        ${scoutRoutingHtml(s, getState().modelCatalog)}`;
      const persist = async (patch) => {
        try {
          const saved = await api("/api/settings", patch);
          const st = getState();
          if (st && saved && typeof saved === "object") st.settings = saved;
          rerender("routing");
          onSaved?.();
        } catch (e) {
          toast(e.message, { error: true });
          rerender("routing");
        }
      };
      c.querySelector("[data-smartrouting]").onchange = (e) => persist({ smartRouting: e.target.checked });
      c.querySelector("[data-promptsuggestions]").onchange = (e) => persist({ promptSuggestions: e.target.checked }); // v1.2.19
      c.querySelector("[data-specialtyrouting]").onchange = (e) => persist({ specialtyRouting: e.target.checked }); // v2.8.0
      c.querySelector("[data-modeltiering]").onchange = (e) => persist({ smartModelTiering: e.target.checked });
      c.querySelectorAll("[data-cap-reset]").forEach((b) => (b.onclick = () => persist({ capabilityDefaultsPatch: { [b.dataset.capReset]: null } })));
      const clear = c.querySelector("[data-cap-clear]");
      if (clear) clear.onclick = () => persist({ capabilityDefaults: {} });
      // v1.2.30 Queen Bee quota protection: auto-delegate toggle + Scout / Big Reads model slot (each change saves at once)
      c.querySelector("[data-autodelegate]").onchange = (e) => persist({ autoDelegateReads: e.target.checked });
      const scoutPick = () => {
        const [providerId, ...rest] = String(c.querySelector("[data-scout-model]").value).split("::");
        const effort = c.querySelector("[data-scout-effort]").value || null;
        persist({ taskModels: { scout: { providerId, model: rest.join("::"), effort } } });
      };
      c.querySelector("[data-scout-model]").onchange = scoutPick;
      c.querySelector("[data-scout-effort]").onchange = scoutPick;
      c.querySelector("[data-scout-reset]").onclick = () => persist({ taskModels: { scout: null } });
      // v2.5.4 Deep Queen model / effort picker (Settings › Routing; saves immediately via taskModels.queen)
      const queenPick = () => {
        const [providerId, ...rest] = String(c.querySelector("[data-queen-model]").value).split("::");
        const effort = c.querySelector("[data-queen-effort]").value || null;
        persist({ taskModels: { queen: { providerId, model: rest.join("::"), effort } } });
      };
      c.querySelector("[data-queen-model]").onchange = queenPick;
      c.querySelector("[data-queen-effort]").onchange = queenPick;
      c.querySelector("[data-queen-reset]").onclick = () => persist({ taskModels: { queen: null } });
      // v1.2.32 Queen speed: Fast Coordinator toggle + model / effort slot (each change saves at once)
      c.querySelector("[data-fastcoord]").onchange = (e) => persist({ fastCoordinatorEnabled: e.target.checked });
      const coordPick = () => {
        const [providerId, ...rest] = String(c.querySelector("[data-coord-model]").value).split("::");
        const effort = c.querySelector("[data-coord-effort]").value || null;
        persist({ taskModels: { coordinator: { providerId, model: rest.join("::"), effort } } });
      };
      c.querySelector("[data-coord-model]").onchange = coordPick;
      c.querySelector("[data-coord-effort]").onchange = coordPick;
      c.querySelector("[data-coord-reset]").onclick = () => persist({ taskModels: { coordinator: null } });
    } else if (section === "voice") {
      const keyField = (prov, label, hint) => `<label class="field" data-keyrow="${prov}">${label}<span class="key-row"><input type="password" data-key="${prov}" placeholder="Paste key — saved encrypted" autocomplete="off" spellcheck="false"><button type="button" class="btn sm" data-keysave="${prov}">Save key</button><button type="button" class="btn sm" data-keyclear="${prov}">Clear</button></span><small><span class="key-badge" data-keybadge="${prov}">checking…</span> ${hint}</small></label>`;
      c.innerHTML = `<div class="set-sec" data-subpage="engines"><h3>Speech Engines</h3>
        <div class="opt-card">
          <label class="field">Voice Engine<select data-vtts>${TTS_ENGINE_IDS.map((id) => `<option value="${id}">${esc(TTS_ENGINE_INFO[id].label)}</option>`).join("")}</select><small data-vtts-hint></small></label>
          <label class="field">Read Aloud Voice<select data-vreadaloud><option value="match">Match Voice Engine</option><option value="openai">OpenAI TTS (uses OpenAI API key)</option><option value="edge">Edge Online (free)</option><option value="kokoro">Kokoro (offline)</option><option value="piper">Piper (offline)</option><option value="windows">Windows Built-in (offline)</option></select><small>Used when clicking the speaker button on a chat reply (OpenAI TTS uses your encrypted OpenAI key, falling back to Edge Online only if no key is saved).</small></label>
          <label class="field" data-vmodel-row>Realtime model<select data-vmodel><option value="gpt-realtime-mini">gpt-realtime-mini (fast, low cost)</option><option value="gpt-realtime">gpt-realtime (best quality)</option></select><small>Used in OpenAI Realtime mode.</small></label>
          <label class="field" data-vedge-row>Edge Online voice<select data-vedge></select><small>Used by Edge Online and GPT Voice fallback.</small></label>
        </div></div>
        <div class="set-sec" data-subpage="dictation"><h3>Dictation</h3>
        <div class="opt-card">
          <label class="field">Dictation Engine<select data-vstt>${STT_ENGINE_IDS.map((id) => `<option value="${id}">${esc(STT_ENGINE_INFO[id].label)}</option>`).join("")}</select><small data-vstt-hint></small></label>
        </div></div>
        <div class="set-sec" data-subpage="playback"><h3>Auto-Read &amp; Audio Focus</h3>
        <div class="opt-card">
          ${tog("data-vautoread", Boolean(draft.voice.autoReadAloud), "Auto-read replies aloud", "Automatically speak new Queen and Direct replies using your Read Aloud Voice (click the speaker icon on any reply to read on demand).")}
          ${tog("data-vsingleaudio", draft.voice.singleAudioAutoPause !== false, "One audio source at a time", "Automatically pause other Browser tabs when a new tab plays or Read Aloud / Voice speaks, and resume the previous tab when it stops.")}
        </div></div>
        <div class="set-sec" data-vmodels-sec data-subpage="engines"><h3>Offline Voice Models</h3><p class="desc">One-click downloads saved in your models folder. <span data-vmodels-dir></span> <button type="button" class="linklike" data-vmodels-dir-link>Change folder in Storage &amp; Cleanup</button></p>
        <div class="opt-card opt-card-pad"><div class="vm-list" data-vmodels><div class="vm-empty">checking…</div></div></div></div>
        <div class="set-sec" data-subpage="dictation"><h3>Microphone &amp; Input</h3>
        <div class="opt-card">
          <label class="field">Microphone input<select data-vmic><option value="">System default</option></select><div class="vmic-test-row"><button type="button" class="btn sm" data-vmic-test>Test Mic</button><div class="vmic-meter" aria-label="Microphone level"><i data-vmic-bar></i></div></div><small data-vmic-hint>Falls back to System default if unplugged.</small></label>
          ${tog("data-vptt", draft.voice.pushToTalk, "Push-to-Talk", "Hold the key to talk; off = hands-free mic.")}
          <label class="field" data-vkey-row>Push-to-talk key<select data-vkey>${PTT_KEYS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>Works while the chat tab is open and no text field is focused.</small></label>
          <label class="field" data-vmute-row>Auto-mute after silence (seconds)<input type="number" min="5" max="300" step="1" data-vmute value="${esc(draft.voice.autoMuteSec)}"><small>5–300 · default 20 (hands-free mode)</small></label>
        </div></div>
        <div class="set-sec" data-vkeys-sec data-subpage="engines"><h3>API Keys (encrypted)</h3><p class="desc">Stored only on this computer, encrypted with Windows DPAPI.</p>
        <div class="opt-card">${keyField("openai", "OpenAI API key", "for GPT Voice")}${keyField("anthropic", "Anthropic API key", "for Anthropic API key mode")}</div></div>`;
      // v1.2.34 engine switchers + one-click offline models + v1.3.13 dynamic visibility
      const OFFLINE_DL_TTS = new Set(["kokoro", "piper"]);
      const OFFLINE_DL_STT = new Set(["parakeet", "whisper", "zipformer", "moonshine"]);
      // ==== Page: Voice — engines, models to download, keys and the microphone test ====
      let vmodels = [];
      let vready = {};
      let vHasKey = null; // null = key status not loaded yet
      const fmtSize = (m) => fmtBytes(m.state === "installed" && m.diskBytes ? m.diskBytes : m.bytes);
      const engineHint = (sel, info, kind) => {
        const id = sel.value;
        const el = c.querySelector(`[data-v${kind}-hint]`);
        if (!el) return;
        const mm = vmodels.find((x) => x.id === id);
        if (kind === "tts" && id === "gpt" && vHasKey === false) { // say which voice REALLY speaks without a key
          const av = activeVoice("gpt", { hasOpenAiKey: false, ready: vready });
          el.innerHTML = `${esc(info.gpt.detail)} · <span class="vm-badge warn" data-vactive="${esc(av.engine || "")}">Active: ${esc(av.label)}</span> ${esc(av.reason)} - save one below to use GPT Voice.`;
          return;
        }
        if (kind === "tts" && id === "gpt" && vHasKey) {
          el.innerHTML = `${esc(info.gpt.detail)} · <span class="vm-badge ok" data-vactive="gpt">Active: GPT Voice</span>`;
          return;
        }
        if (!mm) {
          el.innerHTML = esc(info[id]?.detail || "");
          return;
        }
        if (vready[id]) {
          el.innerHTML = `${esc(info[id].detail)} · <span class="vm-badge ok">Ready</span>`;
          return;
        }
        const busy = mm.state === "downloading" || mm.state === "extracting" || mm.state === "queued";
        el.innerHTML = busy ? `<span class="vm-badge busy">${mm.state === "extracting" ? "Unpacking…" : `Downloading ${Math.round(mm.progress * 100)}%`}</span>`
          : `<span class="vm-badge warn">Not downloaded</span> Falls back to Windows Built-in until you <button type="button" class="linklike" data-vmdl="${esc(id)}">download it (${fmtSize(mm)})</button>.`;
        el.querySelector("[data-vmdl]")?.addEventListener("click", () => modelAction("download", id));
      };
      const tts = c.querySelector("[data-vtts]");
      tts.value = TTS_ENGINE_IDS.includes(draft.voice.ttsEngine) ? draft.voice.ttsEngine : (draft.voice.mode === "local" ? "windows" : "gpt");
      const ra = c.querySelector("[data-vreadaloud]"); if (ra) { ra.value = draft.voice.readAloudEngine || "match"; ra.onchange = () => { draft.voice.readAloudEngine = ra.value; syncVoiceVisibility(); }; }
      const stt = c.querySelector("[data-vstt]");
      stt.value = STT_ENGINE_IDS.includes(draft.voice.sttEngine) ? draft.voice.sttEngine : "windows";
      const syncVoiceVisibility = () => {
        const isGpt = tts.value === "gpt";
        const raVal = ra?.value || "match";
        const needsEdge = tts.value === "edge" || isGpt || raVal === "edge" || raVal === "openai";
        const needsOffline = OFFLINE_DL_TTS.has(tts.value) || OFFLINE_DL_TTS.has(raVal) || OFFLINE_DL_STT.has(stt.value);
        const isPtt = Boolean(draft.voice.pushToTalk);
        const needsAnthropicKey = Boolean(draft.safety?.claudeApiKeyMode);
        const setH = (sel, hide) => {
          const el = c.querySelector(sel);
          if (el) el.hidden = Boolean(hide);
        };
        setH("[data-vmodel-row]", !isGpt);
        setH("[data-vedge-row]", !needsEdge);
        // v2.4 Wave C3: whole blocks are flagged (data-dyn-hide) so the sub-page filter stays in charge of .hidden
        const setSecH = (sel, hide) => {
          const el = c.querySelector(sel);
          if (!el) return;
          el.dataset.dynHide = hide ? "1" : "0";
          el.hidden = Boolean(hide);
          if (!hide) reapplyLeafFilter?.();
        };
        setSecH("[data-vmodels-sec]", !needsOffline);
        setH("[data-vkey-row]", !isPtt);
        setH("[data-vmute-row]", isPtt);
        setH('[data-keyrow="openai"]', !isGpt && raVal !== "openai");
        setH('[data-keyrow="anthropic"]', !needsAnthropicKey);
        setSecH("[data-vkeys-sec]", !isGpt && raVal !== "openai" && !needsAnthropicKey);
      };
      const hints = () => {
        engineHint(tts, TTS_ENGINE_INFO, "tts");
        engineHint(stt, STT_ENGINE_INFO, "stt");
        syncVoiceVisibility();
      };
      tts.onchange = () => {
        draft.voice.ttsEngine = tts.value;
        draft.voice.mode = tts.value === "gpt" ? "realtime" : "local";
        hints();
      };
      stt.onchange = () => {
        draft.voice.sttEngine = stt.value;
        hints();
      };
      const edge = c.querySelector("[data-vedge]");
      const fillEdge = (list) => { const cur = draft.voice.edgeVoice || "en-US-EmmaMultilingualNeural"; const all = [...new Set([cur, ...(list || [])])]; edge.innerHTML = all.map((v) => `<option value="${esc(v)}">${esc(v.replace(/Neural$/, "").replace(/^(\w+-\w+)-/, "$1 · "))}</option>`).join(""); edge.value = cur; };
      fillEdge([]);
      edge.onchange = () => { draft.voice.edgeVoice = edge.value; };
      const renderModels = () => {
        const box = c.querySelector("[data-vmodels]");
        if (!box) return;
        if (!vmodels.length) {
          box.innerHTML = `<div class="vm-empty">Offline models are unavailable.</div>`;
          return;
        }
        box.innerHTML = vmodels.map((mm) => {
          const busy = mm.state === "downloading" || mm.state === "extracting" || mm.state === "queued";
          const badge = mm.state === "installed" ? `<span class="vm-badge ok">Installed</span>` : busy ? `<span class="vm-badge busy">${mm.state === "queued" ? "Queued" : mm.state === "extracting" ? "Unpacking…" : `Downloading ${Math.round(mm.progress * 100)}%`}</span>` : mm.state === "error" ? `<span class="vm-badge err" data-tip="${esc(mm.error || "")}">Failed</span>` : `<span class="vm-badge">Not downloaded</span>`;
          const kind = mm.kind === "tts" ? "Voice" : mm.kind === "stt" ? "Dictation" : "Runtime";
          const btn = !mm.supported ? `<span class="vm-note">Windows x64 only</span>` : busy ? `<button type="button" class="btn sm" data-vmrm="${esc(mm.id)}">Cancel</button>`
            : mm.state === "installed" ? `<button type="button" class="btn sm" data-vmrm="${esc(mm.id)}">Remove</button>` : `<button type="button" class="btn sm primary" data-vmdl="${esc(mm.id)}">${mm.state === "error" ? "Retry" : "Download"}</button>`;
          return `<div class="vm-row" data-vmrow="${esc(mm.id)}"><div class="vm-main"><b>${esc(mm.label)}</b> <span class="vm-kind">${kind}</span> ${badge}<small>${esc(mm.detail)} · ${fmtSize(mm)}${mm.state === "error" && mm.error ? ` · ${esc(mm.error)}` : ""}</small>${busy ? `<div class="vm-bar"><i style="width:${Math.round(mm.progress * 100)}%"></i></div>` : ""}</div>${btn}</div>`;
        }).join("");
        box.querySelectorAll("[data-vmdl]").forEach((b) => (b.onclick = () => modelAction("download", b.dataset.vmdl)));
        box.querySelectorAll("[data-vmrm]").forEach((b) => (b.onclick = () => modelAction("remove", b.dataset.vmrm)));
      };
      const applyModels = (r) => {
        if (Array.isArray(r?.models)) vmodels = r.models;
        if (r?.modelsDir) {
          const d = c.querySelector("[data-vmodels-dir]");
          if (d)
            d.innerHTML = `${modelsDirBadgeHtml(r.modelsDir, esc)} <code>${esc(r.modelsDir.dir || "")}</code>${r.modelsDir.state === "missing" || r.modelsDir.state === "unwritable" ? " Downloads are blocked - reconnect the drive or reset to default." : ""}`;
        }
        vready = r?.ready || Object.fromEntries(vmodels.filter((x) => x.kind !== "runtime").map((x) => [x.id, x.state === "installed" && vmodels.find((y) => y.id === "runtime")?.state === "installed"]));
        renderModels();
        hints();
      };
      async function modelAction(kind, id) {
        try { applyModels(await api(`/api/voice/models/${kind}`, { id })); if (kind === "remove") onSaved?.(); } catch (e) { toast(e.message, { error: true }); }
      }
      if (!deferApi) api("/api/voice/models").then(applyModels).catch(() => applyModels({ models: [] }));
      const dirLink = c.querySelector("[data-vmodels-dir-link]"); // v2.4.3: Settings › Voice links to the models-folder picker
      if (dirLink) dirLink.onclick = () => back.querySelector('.opt-leaf[data-leaf="storage"]')?.click();
      if (onVoiceModels) { window.removeEventListener("hmd:voiceModels", onVoiceModels); onVoiceModels = null; }
      const onModels = (ev) => {
        if (!c.isConnected || !c.querySelector("[data-vmodels]")) {
          window.removeEventListener("hmd:voiceModels", onModels);
          if (onVoiceModels === onModels) onVoiceModels = null;
          return;
        }
        applyModels({ models: ev.detail?.models });
      };
      onVoiceModels = onModels;
      window.addEventListener("hmd:voiceModels", onModels);
      const md = c.querySelector("[data-vmodel]");
      md.value = draft.voice.realtimeModel || "gpt-realtime-mini";
      md.onchange = () => { draft.voice.realtimeModel = md.value; };
      const k = c.querySelector("[data-vkey]");
      k.value = draft.voice.pushToTalkKey || "Space";
      k.onchange = () => { draft.voice.pushToTalkKey = k.value; };
      c.querySelector("[data-vmute]").oninput = (e) => { draft.voice.autoMuteSec = Number(e.target.value); };
      c.querySelector("[data-vptt]").onchange = (e) => {
        draft.voice.pushToTalk = e.target.checked;
        syncVoiceVisibility();
      };
      c.querySelector("[data-vautoread]").onchange = (e) => { draft.voice.autoReadAloud = e.target.checked; };
      c.querySelector("[data-vsingleaudio]").onchange = (e) => { draft.voice.singleAudioAutoPause = e.target.checked; };
      syncVoiceVisibility();
      // v1.3.0: Voice Microphone selector + live AnalyserNode Test Mic level meter (clean track teardown on stop/close)
      const micSel = c.querySelector("[data-vmic]");
      const micTestBtn = c.querySelector("[data-vmic-test]");
      const micBar = c.querySelector("[data-vmic-bar]");
      const micHint = c.querySelector("[data-vmic-hint]");
      const populateMics = async () => {
        if (!micSel || !navigator.mediaDevices?.enumerateDevices) return;
        try {
          const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
          const cur = draft?.voice?.inputDeviceId || "";
          const opts = [`<option value="">System default</option>`];
          let found = !cur;
          devs.forEach((d, idx) => {
            if (!d.deviceId) return;
            if (d.deviceId === cur) found = true;
            opts.push(`<option value="${esc(d.deviceId)}"${d.deviceId === cur ? " selected" : ""}>${esc(d.label || `Microphone ${idx + 1}`)}</option>`);
          });
          if (cur && !found) opts.push(`<option value="${esc(cur)}" selected>Saved microphone (disconnected)</option>`);
          micSel.innerHTML = opts.join("");
          micSel.value = cur;
        } catch { /* enumerateDevices unavailable */ }
      };
      if (!deferApi) populateMics();
      if (micSel) micSel.onchange = () => { if (draft?.voice) draft.voice.inputDeviceId = micSel.value; };
      let testStream = null;
      let testCtx = null;
      let testRaf = 0;
      const stopMicTest = () => {
        cancelAnimationFrame(testRaf); testRaf = 0;
        if (testStream) {
          try { testStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
          testStream = null;
        }
        if (testCtx) {
          try { testCtx.close(); } catch { /* ignore */ }
          testCtx = null;
        }
        if (micBar) micBar.style.width = "0%";
        if (micTestBtn) micTestBtn.textContent = "Test Mic";
        if (micTestStop === stopMicTest) micTestStop = null;
      };
      if (micTestBtn) micTestBtn.onclick = async () => {
        if (testStream) {
          stopMicTest();
          return;
        }
        if (!navigator.mediaDevices?.getUserMedia) { toast("Microphone test is not available here", { error: true }); return; }
        const devId = draft?.voice?.inputDeviceId || "";
        try {
          try {
            testStream = await navigator.mediaDevices.getUserMedia(devId ? { audio: { deviceId: { exact: devId } } } : { audio: true });
          } catch (e) {
            if (!devId) throw e;
            testStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (micHint) micHint.textContent = "Saved mic unavailable — testing System default.";
          }
          populateMics(); // labels unlock after mic permission grant
          const Ctx = window.AudioContext || window.webkitAudioContext;
          testCtx = new Ctx();
          const src = testCtx.createMediaStreamSource(testStream);
          const an = testCtx.createAnalyser();
          an.fftSize = 256;
          src.connect(an);
          const buf = new Uint8Array(an.fftSize);
          micTestBtn.textContent = "Stop Test";
          micTestStop = stopMicTest;
          const tick = () => {
            if (!testStream || !c.isConnected) {
              stopMicTest();
              return;
            }
            an.getByteTimeDomainData(buf);
            let sum = 0;
            for (const v of buf) {
              const x = (v - 128) / 128;
              sum += x * x;
            }
            const pct = Math.min(100, Math.round(Math.sqrt(sum / buf.length) * 320));
            if (micBar) micBar.style.width = `${pct}%`;
            testRaf = requestAnimationFrame(tick);
          };
          testRaf = requestAnimationFrame(tick);
        } catch (e) {
          stopMicTest();
          toast(`Mic test failed: ${e.message}`, { error: true });
        }
      };
      const badges = (st) => {
        for (const [prov, has] of [["openai", st.hasOpenAiKey], ["anthropic", st.hasAnthropicKey]]) {
          const b = c.querySelector(`[data-keybadge="${prov}"]`);
          if (!b) continue;
          b.textContent = has ? "Key saved (encrypted)" : "No key";
          b.classList.toggle("ok", Boolean(has));
        }
        vHasKey = Boolean(st.hasOpenAiKey); hints();
      };
      if (!deferApi) api("/api/voice/status").then((st) => {
        badges(st);
        fillEdge(st.edgeVoices);
      }).catch(() => {});
      c.querySelectorAll("[data-keysave]").forEach((b) => (b.onclick = async () => {
        const prov = b.dataset.keysave;
        const inp = c.querySelector(`[data-key="${prov}"]`);
        const v = inp.value.trim();
        inp.value = "";
        if (!v) {
          toast("Paste a key first", { error: true });
          return;
        }
        try {
          badges(await api("/api/voice/key", { provider: prov, apiKey: v }));
          toast(`${prov === "openai" ? "OpenAI" : "Anthropic"} key saved (encrypted)`);
          onSaved?.();
        } catch (e) {
          toast(e.message, { error: true });
        }
      }));
      c.querySelectorAll("[data-keyclear]").forEach((b) => (b.onclick = async () => {
        try {
          badges(await api("/api/voice/key", { provider: b.dataset.keyclear, clear: true }));
          toast("Key removed");
          onSaved?.();
        } catch (e) {
          toast(e.message, { error: true });
        }
      }));
    } else if (section === "browser_import") { // v1.3.16 Browser Import, Passwords & Ad Blocker
      c.innerHTML = `<div data-bi-main></div><div data-v2o-host="adblock"></div>`;
      if (!deferApi) {
        mountBrowserImportPanel(c.querySelector("[data-bi-main]"));
        mountV2OptionsPanel(c.querySelector('[data-v2o-host="adblock"]'), { api, toast, esc, cards: ["adblock"] });
      }
    } else if (section === "backup_sync") { // v2.1.0 Backup, Sync & Peer Collaboration only (zero unrelated tools)
      c.innerHTML = `<div data-bs-main></div><div data-v2o-host="peers"></div>`;
      if (!deferApi) {
        mountBackupSyncPanel(c.querySelector("[data-bs-main]"), { api, toast, esc, pickFolder });
        mountV2OptionsPanel(c.querySelector('[data-v2o-host="peers"]'), { api, toast, esc, cards: ["peers"] });
      }
    } else if (section === "storage") { // v2.4.3 Storage & Cleanup + machine-local voice models folder (in-modal DOM only, GPU-00)
      c.innerHTML = `<div data-st-main></div>`;
      if (!deferApi) mountStoragePanel(c.querySelector("[data-st-main]"), { api, toast, esc, pickFolder });
    } else if (section === "appinfo") { // v1.2.34 About (last section)
      c.innerHTML = aboutHtml(null);
      api("/api/about").then((info) => {
        if (c.isConnected) {
          c.innerHTML = aboutHtml(info);
          wireAboutUpdate(c, { api, onStatus: onUpdateStatus, onInstall: onInstallUpdate });
        }
      }, (e) => { if (c.isConnected) c.innerHTML = aboutHtml({ error: e?.message || "request failed" }); });
    } else {
      const st = getState();
      c.innerHTML = `<div class="set-sec" data-subpage="updates"><h3>Display name</h3><div class="opt-card"><label class="field">Name<input type="text" data-name maxlength="40" placeholder="You" value="${esc(draft.displayName)}"><small>Shown on your chat messages (stays on this computer).</small></label></div></div>
        <div class="set-sec" data-subpage="data"><h3>Data &amp; Sync</h3><div class="opt-card opt-card-pad"><p class="desc" style="margin:0 0 6px">Storage mode: <b>${esc(st.storage || "standalone")}</b>. Toggle Sync Antigravity from the top bar (↻).</p>
        <p class="desc" style="margin:0">Zero telemetry: nothing is sent anywhere; state is kept in this computer's app-data folder.${st.recovery?.status === "corrupt" ? ` A corrupt state file was backed up on startup.` : ""}</p>
        <p class="desc" style="margin:6px 0 0">Encrypted backups, sync folders and peers live under <b>General › Backup, Sync &amp; Peers</b>.</p></div></div>
        ${updatesHtml(st.settings?.updates)}`;
      c.querySelector("[data-name]").oninput = (e) => { draft.displayName = e.target.value; };
      wireUpdates(c);
    }
  }

  // ==== Updates, panels, and the Customizer page ====
  // v1.3.13 automatic updates + auto-install on launch ON by default (both toggleable off in Options)
  function updatesHtml(u = {}) {
    const disabled = u?.check === false;
    const noAutoInstall = u?.autoInstallOnLaunch === false;
    return `<div class="set-sec" data-updates data-subpage="updates"><h3>Updates</h3><p class="desc">Checks on launch and every 5 minutes for newer verified Hivemind Desktop releases.</p>
      <div class="opt-card">${tog("data-upd-disable", disabled, "Disable automatic updates", "Automatic update checks are on by default")}
      <div data-upd-autoinstall-row${disabled ? " hidden" : ""}>${tog("data-upd-no-autoinstall", noAutoInstall, "Disable auto-update on launch", "Off = automatically downloads, verifies and installs newer releases on launch")}</div>
      <div class="opt-row"><div class="opt-row-info"><span class="opt-row-title">Manual check</span><span class="opt-row-hint set-msg" data-upd-msg></span></div><div class="opt-row-ctl"><button type="button" class="btn sm" data-upd-now>Check now</button><button type="button" class="btn sm primary" data-upd-go hidden></button></div></div></div></div>`;
  }
  function wireUpdates(c) {
    const box = c.querySelector("[data-updates]");
    if (!box) return;
    const msg = box.querySelector("[data-upd-msg]");
    const go = box.querySelector("[data-upd-go]");
    const autoRow = box.querySelector("[data-upd-autoinstall-row]");
    const show = (s) => {
      onUpdateStatus(s);
      if (go) {
        const text = s?.enabled && s?.updateAvailable && s?.latest ? `Update to v${s.latest}` : "";
        go.hidden = !text;
        go.textContent = text;
      }
      msg.classList.toggle("err", Boolean(s?.error));
      msg.textContent = !s ? "" : s.error ? `Check failed: ${s.error}` : !s.enabled ? (s.reason || "Automatic updates are disabled") : s.updateAvailable ? `Update available: v${s.latest}` : s.latest ? `Up to date (v${s.current})` : "";
    };
    const save = async (patch) => {
      try {
        const r = await api("/api/updates/settings", patch);
        const st = getState();
        if (st?.settings) st.settings.updates = r.settings;
        if (autoRow) autoRow.hidden = r.settings?.check === false;
        show(r.status);
      }
      catch (e) {
        msg.classList.add("err");
        msg.textContent = e.message;
      }
    };
    if (go) go.onclick = () => onInstallUpdate();
    box.querySelector("[data-upd-disable]").onchange = (e) => save({ check: !e.target.checked });
    const noAuto = box.querySelector("[data-upd-no-autoinstall]");
    if (noAuto) noAuto.onchange = (e) => save({ autoInstallOnLaunch: !e.target.checked });
    box.querySelector("[data-upd-now]").onclick = async () => { msg.classList.remove("err"); msg.textContent = "Checking…"; try { show(await api("/api/updates/check?force=1&manual=1")); } catch (e) { msg.classList.add("err"); msg.textContent = e.message; } };
  }

  function panelRows() {
    const mins = L.opts.minSizes || {};
    return PANEL_IDS.filter((p) => p !== "commands").map((p) => {
      const st = L.paneState(p);
      const shown = st.inTree && !st.closed;
      const m = mins[p] || {};
      const d = DEFAULT_MIN_SIZES[p] || {};
      return `<div class="ptr" role="row"><span class="ptn">${esc(PANEL_TITLES[p])}</span>
        <span><input type="checkbox" class="sw sm" data-pvis="${p}" ${shown ? "checked" : ""} aria-label="${esc(PANEL_TITLES[p])} visible"></span>
        <span><input type="checkbox" class="sw sm" data-pcol="${p}" ${st.collapsed ? "checked" : ""} ${shown ? "" : "disabled"} aria-label="${esc(PANEL_TITLES[p])} collapsed"></span>
        <span><select data-prail="${p}" ${st.canRail && shown ? "" : "disabled"}><option value="">Full</option><option value="icon64" ${st.rail === "icon64" ? "selected" : ""}>Icons only · 64 px</option><option value="slim40" ${st.rail === "slim40" ? "selected" : ""}>Slim rail · 40 px</option></select></span>
        <span><input type="number" data-pmin="${p}:w" min="${PROFILE_OPT_LIMITS.minW[0]}" max="${PROFILE_OPT_LIMITS.minW[1]}" step="1" value="${m.w ?? ""}" placeholder="${d.w ?? ""}"></span>
        <span><input type="number" data-pmin="${p}:h" min="${PROFILE_OPT_LIMITS.minH[0]}" max="${PROFILE_OPT_LIMITS.minH[1]}" step="1" value="${m.h ?? ""}" placeholder="${d.h ?? ""}"></span></div>`;
    }).join("");
  }
  function treeHtml(node, path, sib = 1) {
    if (!node) return "";
    const moves = (n) => path.length ? `<span class="at-moves"><button type="button" class="at-btn" data-amove="${esc(JSON.stringify([path, -1]))}" ${path[path.length - 1] === 0 ? "disabled" : ""} aria-label="Move up">↑</button><button type="button" class="at-btn" data-amove="${esc(JSON.stringify([path, 1]))}" ${path[path.length - 1] >= n - 1 ? "disabled" : ""} aria-label="Move down">↓</button></span>` : "";
    const flags = [node.closed && "docked", node.collapsed && "collapsed", node.rail && (node.rail === "icon64" ? "icons" : "slim"), node.px && `${node.px}px`].filter(Boolean).map((f) => `<span class="at-flag">${esc(f)}</span>`).join("");
    if (node.type === "tabs")
      return `<div class="at-node at-tabs"><span class="at-kind">▤</span><span class="at-label">${node.panels.map((p) => `<span class="${p === node.active ? "at-on" : ""}">${esc(panelTitle(p))}</span>`).join(" · ")}</span>${flags}${moves(sib)}</div>`;
    const kids = node.children.map((ch, i) => `<li>${treeHtml(ch, [...path, i], node.children.length)}</li>`).join("");
    return `<div class="at-node at-split"><span class="at-kind">${node.type === "row" ? "⇹ Row" : "⇵ Column"}</span><span class="at-label muted">${node.children.length} parts</span>${flags}${moves(sib)}</div><ul class="at-kids">${kids}</ul>`;
  }

  function customizerHtml() {
    const ap = customizer.appearance;
    const rng = (k, label, min, max, unit, hint) => `<label class="field">${label} <b class="rv" data-apv="${k}">${ap[k]}${unit}</b><input type="range" class="rng" data-ap="${k}" data-unit="${unit}" min="${min}" max="${max}" step="1" value="${ap[k]}"><small>${hint}</small></label>`;
    const pc = { ...DEFAULT_PROVIDER_COLORS, ...ap.providerColors };
    const bgUrl = ap.bgImage ? withToken(`/api/appearance/background?v=${encodeURIComponent(ap.bgImage.version)}`) : "";
    const bannerStyle = bgUrl ? ` style="background-image:url('${esc(bgUrl)}')"` : "";
    return `<div class="set-sec"><h3>Seasonal Weather &amp; Critters</h3><p class="desc">Same as the top-bar season swapper. Off = no animation at all (0% CPU).</p>
      <div class="opt-card opt-card-pad"><div class="swatches">${SEASONS.map((s) => `<button class="swatch" data-seasonpick="${s}"><span>${SEASON_ICON[s]}</span>${SEASON_LABEL[s]}</button>`).join("")}</div></div></div>
      <div class="set-sec"><h3>Dividers &amp; Panel Glass</h3><p class="desc">Splitter lines between docked panes, and frosted panels over patterns or images.</p><div class="grid3">
        <label class="field">Divider line color<span class="key-row"><input type="color" class="clr" data-apc="dividerColor" value="${esc(ap.dividerColor)}"><code data-apv="dividerColor">${esc(ap.dividerColor)}</code><button type="button" class="btn sm" data-apreset="dividerColor">Theme</button></span><small>#3c4043 default (follows the color theme)</small></label>
        ${rng("dividerWidth", "Divider thickness", 1, 4, "px", "1–4 px")}
        ${rng("panelAlpha", "Panel opacity (glass)", 0, 100, "%", "100% = solid · lower = see-through")}
        ${rng("panelBlur", "Backdrop blur", 0, 24, "px", "0–24 px")}</div></div>
      <div class="set-sec" data-bg-surface-shell hidden><h3>Background Surface</h3>
        <div class="swatches" data-surfaces>${[["solid", "Solid"], ["pattern", "Pattern"], ["image", "Custom Image"]].map(([k, l]) => `<button class="swatch" data-surface="${k}">${l}</button>`).join("")}</div>
        <div data-bg-solid-block>
          <div class="opt-solid-grid">${SOLID_BG_PRESETS.map(([hex, label, sw]) => `<button type="button" class="opt-solid-btn" data-bgsolid="${esc(hex)}"><i style="background:${sw ? esc(sw) : "var(--bg)"}"></i><span>${esc(label)}</span></button>`).join("")}</div>
          <label class="field" style="border-top:1px solid var(--line-soft);margin-top:8px">Custom Color<span class="key-row"><input type="color" class="clr" data-apc="bgColor" value="${esc(ap.bgColor || "#111318")}"><code data-apv="bgColor">${esc(ap.bgColor || "theme")}</code><button type="button" class="btn sm" data-apclr="bgColor">Theme</button></span><small>Solid background hex color (Theme = follow active color theme)</small></label>
        </div>
        <div class="pat-grid" data-bg-pattern-block>${Object.entries(PATTERN_LABELS).map(([k, l]) => `<button class="pat" data-pattern="${k}"><i class="pat-prev" data-pat="${k}"></i>${l}</button>`).join("")}</div>
        <div data-bg-image-block style="margin-top:12px">
          <div class="opt-img-banner" data-bg-banner${bannerStyle}>
            <span class="opt-img-meta" data-bgstat>${ap.bgImage ? `Custom image set (${esc(ap.bgImage.ext.toUpperCase())})` : "No custom image · PNG / JPEG / WebP / GIF up to 8 MB"}</span>
            <span class="opt-img-acts"><button type="button" class="btn sm" data-bgpick>Choose image…</button><button type="button" class="btn sm" data-bgclear${ap.bgImage ? "" : " hidden"}>Clear</button></span>
          </div>
          <input type="file" data-bgfile accept="image/png,image/jpeg,image/webp,image/gif" hidden>
        </div>
        <div data-bg-display-block>
          <label class="field" data-bgscope-row>Show Background In<span class="swatches opt-seg-sm" data-scopes>${Object.entries(BG_SCOPE_LABELS).map(([k, l]) => `<button type="button" class="swatch" data-bgscope="${k}">${esc(l)}</button>`).join("")}</span><small>Chat only = background sits behind chat, every other pane stays solid</small></label>
          ${rng("bgDim", "Dimming", 0, 90, "%", "0–90% darker behind panels")}
        </div></div>
      <div class="set-sec"><h3>Provider Bar Colors</h3><p class="desc">Usage bars, model cards and bee badges.</p>
        <div class="opt-card opt-card-pad"><div class="prov-colors">${PROVIDER_COLOR_KEYS.map((k) => `<label class="pcol"><input type="color" class="clr" data-pcolor="${k}" value="${esc(pc[k])}"><span>${esc(PROVIDER_COLOR_NAMES[k])}</span></label>`).join("")}<button type="button" class="btn sm" data-pcreset>Reset Defaults</button></div></div></div>
      <div class="set-sec"><h3>Custom Chat Icons</h3><p class="desc">Optional: replace a CLI's built-in badge with your own image (up to 128 KB).</p>
        <div class="opt-card opt-card-pad"><div class="cli-icons" data-cliicons>${cliIconRowsHtml(ap)}</div><input type="file" data-clifile accept="${CLI_ICON_ACCEPT}" hidden></div></div>
      <div class="set-sec" data-chat-backdrop-sec><h3>Chat Reading Backdrop</h3><p class="desc">A soft dark column behind chat text so it stays readable over bright wallpapers.</p><div class="opt-card">
        <label class="toggle"><span>Chat reading backdrop<small>Off = text straight on the background.</small></span><input type="checkbox" class="sw" data-apbackdrop ${ap.chatBackdrop !== false ? "checked" : ""}></label>
        <div data-backdrop-sliders${ap.chatBackdrop === false ? " hidden" : ""}>
          ${rng("chatBackdropOpacity", "Darkness", 0, 100, "%", "0–100% · 55% default")}
          ${rng("chatBackdropFeather", "Edge softness", 12, 80, "px", "12–80 px fade · 40 px default")}
          ${rng("chatBackdropWidth", "Width", 0, 100, "%", "0% = chat text width · 100% = full pane")}</div></div></div>
      <div class="set-sec"><h3>Typography &amp; Density</h3><div class="grid3">
        <label class="field">Font family<select data-apsel="font">${Object.entries(FONT_LABELS).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>UI text (code stays monospace)</small></label>
        <label class="field">Density<select data-apsel="density">${Object.entries(DENSITY_LABELS).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>Pane headers &amp; spacing</small></label>
        ${rng("scale", "UI scale", 85, 120, "%", "85–120%")}</div></div>`;
  }

  // v1.2.4: Custom Chat Icons rows (custom icons render only as <img src="data:..."> via cliBadgeHtml)
  function cliIconRowsHtml(ap) {
    const icons = ap.cliIcons || {};
    return CLI_ICON_KEYS.map((k) => `<div class="cli-icon-row"><span class="avatar cli">${cliBadgeHtml(k, icons, { size: 22, title: CLI_ICON_LABELS[k] })}</span><span class="cli-icon-name">${esc(CLI_ICON_LABELS[k])}<small class="muted">${icons[k] ? "Custom icon" : "Built-in badge"}</small></span><button type="button" class="btn sm" data-clipick="${k}">Choose…</button><button type="button" class="btn sm" data-clireset="${k}" ${icons[k] ? "" : "disabled"}>Reset</button></div>`).join("");
  }
  async function readCliIcon(file) {
    const ext = String(file?.name || "").toLowerCase().match(/\.(png|jpe?g|webp|svg)$/)?.[1];
    if (!ext) throw new Error("Icon must be a .png, .jpg, .jpeg, .webp or .svg file");
    if (file.size > CLI_ICON_MAX_BYTES) throw new Error("Icon is larger than 128 KB");
    const mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" }[ext];
    if (file.type && file.type !== mime) throw new Error("File type does not match its extension");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const dataUrl = `data:${mime};base64,${btoa(bin)}`;
    const err = validateCliIconDataUrl(dataUrl);
    if (err) throw new Error(`Icon rejected: ${err}`);
    return dataUrl;
  }

  function wireCustomizer(c) {
    // Mount Solid / Pattern / Custom Image / Display blocks directly into the unified Global Background card slots
    const mountSlot = (slotName, srcSel) => {
      const slot = c.querySelector(`[data-bg-slot="${slotName}"]`);
      const src = c.querySelector(srcSel);
      if (slot && src) slot.appendChild(src);
    };
    mountSlot("solid", "[data-bg-solid-block]");
    mountSlot("pattern", "[data-bg-pattern-block]");
    mountSlot("image", "[data-bg-image-block]");
    mountSlot("display", "[data-bg-display-block]");
    const ap = () => customizer.appearance;
    let activeBgMode = getState().settings?.bgMode || (ap().surface === "solid" ? "none" : ap().surface);
    const sync = () => {
      const a = ap();
      c.querySelectorAll("[data-seasonpick]").forEach((b) => b.classList.toggle("on", b.dataset.seasonpick === a.season));
      c.querySelectorAll("[data-surface]").forEach((b) => b.classList.toggle("on", b.dataset.surface === (a.surface === "image" && !a.bgImage ? "image" : a.surface)));
      c.querySelectorAll("[data-pattern]").forEach((b) => b.classList.toggle("on", b.dataset.pattern === a.pattern));
      c.querySelectorAll("[data-bgsolid]").forEach((b) => b.classList.toggle("on", (a.bgColor || "").toLowerCase() === (b.dataset.bgsolid || "").toLowerCase()));
      c.querySelectorAll("[data-apsel]").forEach((s) => { s.value = a[s.dataset.apsel]; });
      const st = c.querySelector("[data-bgstat]");
      if (st)
        st.textContent = a.bgImage ? `Custom image set (${a.bgImage.ext.toUpperCase()})` : "No custom image · PNG / JPEG / WebP / GIF up to 8 MB";
      const clr = c.querySelector("[data-bgclear]");
      if (clr) clr.hidden = !a.bgImage;
      const ban = c.querySelector("[data-bg-banner]");
      if (ban)
        ban.style.backgroundImage = a.bgImage ? `url("${withToken(`/api/appearance/background?v=${encodeURIComponent(a.bgImage.version)}`)}")` : "";
      const dv = c.querySelector('[data-apv="dividerColor"]');
      if (dv) dv.textContent = a.dividerColor;
      const bgc = c.querySelector('[data-apv="bgColor"]');
      if (bgc) bgc.textContent = a.bgColor || "theme";
      const bgcIn = c.querySelector('[data-apc="bgColor"]');
      if (bgcIn && a.bgColor) bgcIn.value = a.bgColor;
      c.querySelectorAll("[data-bgscope]").forEach((b) => b.classList.toggle("on", b.dataset.bgscope === (a.bgScope || "app")));
      const scopeRow = c.querySelector("[data-bgscope-row]");
      if (scopeRow) scopeRow.hidden = activeBgMode === "slideshow";
      const winRow = c.querySelector("[data-win-effect-row]");
      if (winRow) {
        const validWinEffect = activeBgMode === "none" && a.surface === "solid" && !a.bgColor;
        winRow.hidden = !validWinEffect;
      }
      const eb = c.querySelector('[data-apv="edgeBorderColor"]');
      if (eb) eb.textContent = a.edgeBorderColor || "theme";
      const edgeRow = c.querySelector("[data-edge-color-row]");
      if (edgeRow) edgeRow.hidden = !a.edgeBorders;
      c.querySelectorAll('[data-ap="bgDim"]').forEach((r) => { r.value = a.bgDim; });
      c.querySelectorAll("[data-apbackdrop]").forEach((i) => { i.checked = a.chatBackdrop !== false; });
      const bdSliders = c.querySelector("[data-backdrop-sliders]");
      if (bdSliders) bdSliders.hidden = a.chatBackdrop === false;
      c.querySelectorAll('[data-ap^="chatBackdrop"]').forEach((r) => { r.disabled = a.chatBackdrop === false; });
      c.querySelectorAll('[data-apv="bgDim"], [data-apv2="bgDim"]').forEach((v) => { v.textContent = `${a.bgDim}%`; });
    };
    c.addEventListener("hmd:bgmode", (ev) => {
      activeBgMode = ev.detail?.mode || "none";
      sync();
    });
    c.querySelectorAll("[data-bgsolid]").forEach((b) => (b.onclick = () => {
      const hex = b.dataset.bgsolid || "";
      customizer.set({ surface: "solid", bgColor: hex });
      api("/api/settings", { bgMode: "none" }).catch(() => {});
      sync();
    }));
    c.querySelectorAll("[data-bgscope]").forEach((b) => (b.onclick = () => {
      customizer.set({ bgScope: b.dataset.bgscope });
      sync();
    }));
    c.querySelectorAll("[data-apbackdrop]").forEach((i) => (i.onchange = () => {
      customizer.set({ chatBackdrop: i.checked });
      sync();
    })); // v1.2.34
    c.querySelectorAll("[data-seasonpick]").forEach((b) => (b.onclick = () => {
      customizer.setSeason(b.dataset.seasonpick);
      sync();
    }));
    c.querySelectorAll("[data-ap]").forEach((r) => (r.oninput = () => {
      const k = r.dataset.ap;
      c.querySelectorAll(`[data-apv="${k}"], [data-apv2="${k}"]`).forEach((v) => {
        v.textContent = `${r.value}${r.dataset.unit}`;
      });
      customizer.set({ [k]: Number(r.value) });
      c.querySelectorAll(`[data-ap="${k}"]`).forEach((o) => { if (o !== r) o.value = r.value; });
    }));
    c.querySelectorAll("[data-apc]").forEach((i) => (i.oninput = () => {
      customizer.set({ [i.dataset.apc]: i.value });
      sync();
    }));
    c.querySelectorAll("[data-apclr]").forEach((b) => (b.onclick = () => {
      customizer.set({ [b.dataset.apclr]: "" });
      sync();
    }));
    c.querySelectorAll("[data-apreset]").forEach((b) => (b.onclick = () => {
      const k = b.dataset.apreset;
      customizer.set({ [k]: DEFAULT_APPEARANCE[k] });
      const i = c.querySelector(`[data-apc="${k}"]`);
      if (i) i.value = DEFAULT_APPEARANCE[k];
      sync();
    }));
    c.querySelectorAll("[data-apsel]").forEach((s) => (s.onchange = () => customizer.set({ [s.dataset.apsel]: s.value })));
    const ensureVisibleSurface = (nextSurface) => {
      if (nextSurface === "pattern" || nextSurface === "image") {
        if ((ap().panelAlpha ?? 100) >= 98) {
          toast("Panel opacity adjusted to 84% so your background shows through", { ms: 2600 });
          return { panelAlpha: 84 };
        }
      } else if (nextSurface === "solid" && ap().panelAlpha === 84) {
        return { panelAlpha: 100 };
      }
      return {};
    };
    c.querySelectorAll("[data-surface]").forEach((b) => (b.onclick = () => {
      const k = b.dataset.surface;
      if (k === "image" && !ap().bgImage) {
        c.querySelector("[data-bgfile]").click();
        return;
      }
      customizer.set({ surface: k, ...(k === "pattern" && ap().pattern === "none" ? { pattern: "hex" } : {}), ...ensureVisibleSurface(k) });
      sync();
    }));
    c.querySelectorAll("[data-pattern]").forEach((b) => (b.onclick = () => {
      customizer.set({ pattern: b.dataset.pattern, surface: "pattern", ...ensureVisibleSurface("pattern") });
      api("/api/settings", { bgMode: "pattern" }).catch(() => {});
      sync();
    }));
    c.querySelector("[data-bgpick]").onclick = () => c.querySelector("[data-bgfile]").click();
    c.querySelector("[data-bgfile]").onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f) return;
      try {
        await customizer.uploadBackground(f);
        const vis = ensureVisibleSurface("image");
        if (Object.keys(vis).length) customizer.set(vis);
        else toast("Background image set");
        api("/api/settings", { bgMode: "image" }).catch(() => {});
      } catch (err) { toast(err.message, { error: true }); }
      sync();
    };
    c.querySelector("[data-bgclear]").onclick = async () => {
      try {
        await customizer.clearBackground();
        if (ap().surface === "solid" && ap().panelAlpha === 84) customizer.set({ panelAlpha: 100 });
        api("/api/settings", { bgMode: "none" }).catch(() => {});
        toast("Background image cleared");
      } catch (err) { toast(err.message, { error: true }); }
      sync();
    };
    c.querySelectorAll("[data-pcolor]").forEach((i) => (i.oninput = () => {
      customizer.set({ providerColors: { ...ap().providerColors, [i.dataset.pcolor]: i.value } });
    }));
    const cliBox = c.querySelector("[data-cliicons]");
    const cliFile = c.querySelector("[data-clifile]");
    let cliKey = "";
    const cliRedraw = () => { if (cliBox) cliBox.innerHTML = cliIconRowsHtml(ap()); };
    cliBox?.addEventListener("click", (e) => {
      const pick = e.target.closest("[data-clipick]");
      const reset = e.target.closest("[data-clireset]");
      if (pick) {
        cliKey = pick.dataset.clipick;
        cliFile.click();
      } else if (reset) {
        const next = { ...(ap().cliIcons || {}) };
        delete next[reset.dataset.clireset];
        customizer.set({ cliIcons: next });
        cliRedraw();
      }
    });
    if (cliFile) cliFile.onchange = async (e) => {
      const f = e.target.files?.[0];
      e.target.value = "";
      if (!f || !CLI_ICON_KEYS.includes(cliKey)) return;
      try {
        const url = await readCliIcon(f);
        customizer.set({ cliIcons: { ...(ap().cliIcons || {}), [cliKey]: url } });
        cliRedraw();
        toast(`${CLI_ICON_LABELS[cliKey]} icon set`);
      } catch (err) {
        toast(err.message, { error: true });
      }
    };
    c.querySelector("[data-pcreset]").onclick = () => {
      customizer.set({ providerColors: {} });
      c.querySelectorAll("[data-pcolor]").forEach((i) => { i.value = DEFAULT_PROVIDER_COLORS[i.dataset.pcolor]; });
    };
    sync();
  }

  // ==== Models and saving ====
  /** v1.2.28: "Models" - the one-click Update Models button + a Default model pin per installed CLI seat. */
  function modelsSection(provs) {
    const catalog = Array.isArray(getState().modelCatalog) ? getState().modelCatalog : [];
    const seats = (provs?.providers || []).filter((p) => p && p.binPath && p.tier !== "local" && !p.queenOnly);
    const rows = seats.map((p) => {
      const entries = [];
      for (const g of catalog) for (const m of g.models || []) if (m.providerId === p.id && m.model) entries.push(m);
      const pin = draft.modelPins[p.id] || "";
      if (pin && !entries.some((m) => m.model === pin)) entries.push({ model: pin, label: pin });
      const opts = entries.map((m) => `<option value="${esc(m.model)}"${m.model === pin ? " selected" : ""}>${esc(m.label || m.model)}</option>`).join("");
      return `<label class="field">${esc(longName(p.id))}<select data-modelpin="${esc(p.id)}"><option value=""${pin ? "" : " selected"}>Auto — latest flagship</option>${opts}</select></label>`;
    }).join("");
    return `<div class="set-sec"><h3>Models</h3><p class="desc">Pull new models from your CLIs, local servers &amp; the GitHub model catalog — no app update needed. A Default model pin keeps a seat on that model.</p>
      <div class="rules-row"><button type="button" class="btn sm" data-models-refresh>↻ Update Models</button><button type="button" class="btn sm ghost" data-goto-cli-updates>CLI &amp; Model Updates →</button></div>
      ${rows ? `<div class="grid2">${rows}</div>` : `<p class="desc">No CLI seats installed.</p>`}</div>
      ${planLabelsSection(provs)}`;
  }

  /** v1.2.29: optional "Plan label" per seat (shown as "Plan: …" in the usage + model card tooltips). Empty = auto. */
  function planLabelsSection(provs) {
    const seats = (provs?.providers || []).filter((p) => p && p.id && p.tier !== "local" && (p.available || draft.planLabels[p.id]));
    if (!seats.length) return "";
    const rows = seats.map((p) => {
      const auto = p.plan?.auto || p.plan?.label || "";
      return `<label class="field">${esc(longName(p.id))}<input type="text" maxlength="40" data-planlabel="${esc(p.id)}" placeholder="${esc(auto ? `Auto: ${auto}` : "Auto")}" value="${esc(draft.planLabels[p.id] || "")}"></label>`;
    }).join("");
    return `<div class="set-sec"><h3>Plan labels</h3><p class="desc">Shown as <b>Plan:</b> in the Live Usage and Model Controls hover tooltips. Claude &amp; Codex plans are detected automatically — label Google, Copilot or Qwen plans yourself (e.g. Google AI Ultra, Copilot Pro). Leave empty for auto.</p>
      <div class="grid2">${rows}</div></div>`;
  }

  function localModelOptions(provs) {
    const out = [];
    for (const l of provs?.localModels || [])
      for (const m of l.models || [])
        out.push(`<option value="${esc(m)}">${esc(m)} · ${esc(longName(l.providerId))}</option>`);
    return out.join("");
  }

  /**
   * v2.5.0 (#12): a 1-click "Upgrade" in CLI & Model Updates already saved the pin server-side. Sync BOTH the draft
   * and the saved baseline (only that seat), so a later Save never reverts it and the upgrade alone never marks dirty.
   */
  function syncUpgradedPin(seat, modelId) {
    if (!draft || typeof seat !== "string" || typeof modelId !== "string" || !seat || !modelId) return;
    draft.modelPins = { ...(draft.modelPins || {}), [seat]: modelId };
    try {
      const base = JSON.parse(initialDraftJson || "{}");
      base.modelPins = { ...(base.modelPins || {}), [seat]: modelId };
      initialDraftJson = JSON.stringify(base);
    } catch { /* no baseline yet */ }
  }

  async function persist(patch) {
    try {
      await api("/api/settings", patch);
      onSaved?.();
    } catch (e) {
      toast(e.message, { error: true });
    }
  }

  // The dialog may be closed while the request runs, so the draft is checked again before it is touched.
  async function save() {
    const msg = back.querySelector("[data-msg]");
    try {
      const cliOverrides = Object.fromEntries(Object.entries(draft.cliOverrides).filter(([, v]) => v));
      const safety = { ...draft.safety };
      const saved = await api("/api/settings", { style: draft.style, palette: draft.palette, displayName: draft.displayName, safety, localModel: draft.localModel, cliOverrides, council: draft.council, voice: { mode: draft.voice.mode, realtimeModel: draft.voice.realtimeModel, pushToTalk: draft.voice.pushToTalk, pushToTalkKey: draft.voice.pushToTalkKey, autoMuteSec: draft.voice.autoMuteSec, ttsEngine: draft.voice.ttsEngine, sttEngine: draft.voice.sttEngine, edgeVoice: draft.voice.edgeVoice, inputDeviceId: draft.voice.inputDeviceId || "", readAloudEngine: draft.voice.readAloudEngine || "match", autoReadAloud: Boolean(draft.voice.autoReadAloud), singleAudioAutoPause: draft.voice.singleAudioAutoPause !== false }, modelPins: draft.modelPins, planLabels: draft.planLabels });
      if (!draft) {
        onSaved?.();
        return;
      } // closed while saving
      applySavedSafety(draft.safety, safety, saved?.safety, back.querySelectorAll("[data-safety]"));
      initialDraftJson = JSON.stringify(draft);
      msg.textContent = "Saved";
      msg.className = "set-msg ok";
      onSaved?.();
    } catch (e) {
      msg.textContent = e.message;
      msg.className = "set-msg err";
    }
  }

  return { open, close, isDirty, get isOpen() {
    return !back.hidden && Boolean(back.querySelector(".modal:not(.small)"));
  } };
}
