// v2.6.0 Studio Setup: one searchable master-detail dialog inside #modalBack (MNU-02). Preset + repo scan preview,
// workspace, the three opt-in switches and an editor for any number of departments (0 to 30+).
// Field edits are drafts until "Save Studio". Structural actions that move saved memory (preset, split, merge, archive,
// delete, reorder) run at once on the server, each from its own click. The *Html functions are pure strings (unit-tested).
import { esc } from "./api.js";
import { DEPT_SEARCH_MIN, deptMatches } from "./bees_panel.js";
import { overlayAbove, paint } from "./studio_hive_view.js";
import "./methods_upgrade.js";
import { arr } from "./shared_utils.js";

const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
export const PRESET_PILLS = Object.freeze([["game_dev", "Game Dev"], ["web_app", "Web App"], ["desktop_app", "Desktop App"], ["blank", "Blank"]]);
/** Above this many departments a soft, dismissible hint appears (never a limit). */
export const SOFT_HINT_ABOVE = 20;
export const HINT_KEY = "hmd_studio_hint20";
const WORKSPACES = [["isolated_worktrees", "Isolated worktrees — each bee works on its own copy", "Best for web and desktop code. Nothing reaches your branch until you merge."], ["in_place_checkpointed", "Checkpointed workspace — edits the real project", "Best for Unreal and other huge projects: no 30 GB copies. The department's files are copied first, and you can put back single files."]];
const SWITCHES = [["memoryEnabled", "Department Memory", "Each department keeps its own rules and decisions across chats."], ["honeyClimbEnabled", "🍯 Honey Climb", "Leads may propose a measured improvement run. It only starts when you click Arm."], ["everBuzzEnabled", "🐝 Ever-Buzz (∞)", "Long runs that rest with 0 tokens between checks. Always needs a stop rule and stays under 70% of the 5h limit."]];
const EFFORTS = [["", "Model default"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Extra"]];

const WORDS = "🐝 bee worker default|⚔️ sword combat battle fight|🏃 run movement character player|🧠 brain ai npc|🌍 world earth map level|🎒 bag inventory items|🖥️ screen ui hud desktop|🌐 web network online globe|🛠️ tools build|🎨 art design color theme|⚙️ gear settings engine system|🧱 brick build blocks|📦 package release ship|🧩 puzzle plugin module|🗄️ database storage files|☁️ cloud server|🌦️ weather rain sky|🚗 car vehicle physics|🪄 magic wand spell|🎞️ film animation|📜 scroll quest story docs|💾 save disk|🏎️ race speed performance|🐉 dragon creature monster|🏪 shop store economy|🔨 hammer craft|🔊 sound audio speaker|✨ sparkle effects vfx shader|🔄 sync refresh update|🔌 plug api integration|💽 disc data|🔑 key auth login|💳 card payment billing|🔎 search find seo|♿ accessibility|🛡️ shield security anti-cheat|🍯 honey|🧪 test lab experiment|🧰 toolbox tooling|🗺️ map navigation|🎯 target goal|🏰 castle base building|🚀 rocket launch deploy|📚 books docs library|💬 chat message social|📷 camera photo|🎬 cinema cutscene|🧬 dna science|🌱 plant growth farm|🔥 fire hot|❄️ snow ice|⚡ lightning fast power|⭐ star favorite|🎮 game controller|🎵 music|📱 phone mobile|📊 chart analytics|📧 mail email|🔔 bell notification|💡 light lighting idea|👥 people users multiplayer|🏆 trophy achievement|🌙 moon night|🐛 bug fix|📝 note writing|🤖 robot bot automation";
const ICON_WORDS = new Map(WORDS.split("|").map((x) => {
  const i = x.indexOf(" ");
  return [x.slice(0, i), x.slice(i + 1)];
}));

/** Presets may arrive as { id: preset } or [preset]. */
export const presetById = (presets, id) => (Array.isArray(presets) ? presets.find((p) => p?.id === id) : presets?.[id]) || null;

/** A folder as the ownership rules see it: forward slashes, no leading ./ or trailing /**, or "" when it is unusable. */
export function cleanFolder(input) {
  const s = String(input ?? "").trim().replace(/\\/g, "/").replace(/\/\*\*?\/?$/, "").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "").replace(/\/{2,}/g, "/");
  return !s || s === "." || /^(?:\/|[a-z]:)/i.test(s) || s.split("/").includes("..") || /[*?<>|"]/.test(s) ? "" : s;
}
/**
 * Overlap check while typing (the server checks again on save). -> [{ level: "error" | "info", ids, text }].
 * Same folder twice or a shared folder = error; a folder inside another department's folder is fine (the deeper one wins).
 */
export function overlapWarnings(departments, sharedPaths = []) {
  const out = [];
  const rows = [];
  for (const d of arr(departments)) if (d && !d.archivedAt && !d.archived) for (const p of arr(d.owns)) {
    const c = cleanFolder(p);
    if (c) rows.push({ d, p: c, k: c.toLowerCase() });
  }
  const shared = arr(sharedPaths).map(cleanFolder).filter(Boolean);
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    for (const s of shared) { const k = s.toLowerCase(); if (a.k === k || a.k.startsWith(`${k}/`)) out.push({ level: "error", ids: [a.d.id], text: `${a.p} is inside the shared folder ${s}, which only the Queen may change.` }); }
    for (let j = i + 1; j < rows.length; j++) {
      const b = rows[j]; if (a.d.id === b.d.id) continue;
      if (a.k === b.k)
        out.push({ level: "error", ids: [a.d.id, b.d.id], text: `${a.p} belongs to both ${a.d.name} and ${b.d.name}. Keep it in one of them.` });
      else {
        const [outer, inner] = b.k.startsWith(`${a.k}/`) ? [a, b] : a.k.startsWith(`${b.k}/`) ? [b, a] : [null, null];
        if (outer)
          out.push({ level: "info", ids: [outer.d.id, inner.d.id], text: `${inner.p} is inside ${outer.p}: ${inner.d.name} owns it, ${outer.d.name} owns the rest.` });
      }
    }
  }
  return out;
}

/** The 1-click alternative Lead as a leadSlot, or null. */
export function suggestedSlot(s) {
  if (!s) return null;
  const m = s.suggestedModel;
  if (m && typeof m === "object")
    return m.providerId ? { providerId: m.providerId, model: m.model || "", effort: m.effort || s.suggestedEffort || "" } : null;
  if (typeof m === "string" && m.includes("::")) {
    const [providerId, model] = m.split("::");
    return { providerId, model, effort: s.suggestedEffort || s.effort || "" };
  }
  const providerId = s.suggestedProviderId || (s.suggestedLabel ? s.providerId : null);
  return providerId && (s.suggestedLabel || m) ? { providerId, model: m || "", effort: s.suggestedEffort || s.effort || "" } : null;
}

const slotOf = (d) => d?.leadSlot ?? d?.modelPin ?? null;
export function leadOptionsHtml(catalog, slot, autoLabel = "") {
  const cur = slot?.providerId ? `${slot.providerId}::${slot.model || ""}` : "";
  let found = !cur;
  const groups = arr(catalog).map((g) => {
    const o = arr(g.models).map((m) => {
      const key = `${m.providerId}::${m.model || ""}`;
      if (key === cur) found = true;
      return `<option value="${esc(key)}"${key === cur ? " selected" : ""}>${esc(m.label || m.model)}${m.available === false ? " (not installed)" : ""}</option>`;
    }).join("");
    return o ? `<optgroup label="${esc(g.label || g.cli || "")}">${o}</optgroup>` : "";
  }).join("");
  return `<option value=""${cur ? "" : " selected"}>Auto${autoLabel ? `: ${esc(autoLabel)}` : ""}</option>${found ? "" : `<option value="${esc(cur)}" selected>${esc(slot.model || slot.providerId)}</option>`}${groups}`;
}

/** v2.8.0 Specialty choices. "" = not set: the department's name decides (the server tells which one that is). */
export function specialtyOptionsHtml(specialties, d = {}) {
  const list = arr(specialties);
  const cur = d.specialty || "";
  const auto = cur || d.draft ? "" : list.find((x) => x.id === d.effectiveSpecialty)?.label || "";
  return `<option value=""${cur ? "" : " selected"}>From the name${auto ? `: ${esc(auto)}` : ""}</option>${cur && !list.some((x) => x.id === cur) ? `<option value="${esc(cur)}" selected>${esc(cur)}</option>` : ""}${list.map((x) => `<option value="${esc(x.id)}"${x.id === cur ? " selected" : ""}>${esc(x.label)}</option>`).join("")}`;
}

/** Searchable in-page icon picker; any emoji typed or pasted into the box can be used as well. */
export function iconPickerHtml({ icons = [], query = "", current = "" } = {}) {
  const q = String(query || "").trim();
  const lower = q.toLowerCase();
  const all = [...new Set([...arr(icons), ...ICON_WORDS.keys()])];
  const hits = q ? all.filter((i) => i === q || lower.split(/\s+/).every((w) => (ICON_WORDS.get(i) || "").includes(w))) : all;
  const custom = q && !/^[\x20-\x7e]*$/.test(q) && !all.includes(q) ? [...q].slice(0, 8).join("") : "";
  return `<div class="hs-icons" data-icon-picker role="group" aria-label="Choose an icon"><input type="search" data-icon-query data-keep="icon-query" value="${esc(query)}" placeholder="Search icons, or paste any emoji" aria-label="Search icons" autocomplete="off" spellcheck="false"><div class="hs-icongrid" data-keep-scroll="icons">${custom ? `<button type="button" class="wide" data-icon="${esc(custom)}">Use ${esc(custom)}</button>` : ""}${hits.map((i) => `<button type="button" data-icon="${esc(i)}" class="${i === current ? "on" : ""}" aria-label="${esc(ICON_WORDS.get(i) || i)}">${esc(i)}</button>`).join("")}${hits.length || custom ? "" : `<span class="muted">No icon found. You can paste an emoji.</span>`}</div></div>`;
}

const sw = (attr, on, label, hint) => `<label class="hs-switch"><span><b>${label}</b><small>${hint}</small></span><input type="checkbox" class="sw" role="switch" ${attr}${on ? " checked" : ""}></label>`;
const chips = (list, attr) => list.map((p) => `<span class="hs-chip"><code>${esc(p)}</code><button type="button" ${attr}="${esc(p)}" aria-label="Remove ${esc(p)}">×</button></span>`).join("");

/** What the folder scan found, in one line. */
const scanSummary = (data) => {
  const n = arr(data.suggestions).length;
  if (data.scaffoldOnly) return n ? `${n} scaffold ${n === 1 ? "folder" : "folders"} found (no code files yet)` : "0 folders found";
  return `${n} folders found${data.coveragePct != null ? ` · ${int(data.coveragePct)}% of your source files covered` : ""}`;
};
export function presetPreviewHtml({ presetId, presets, addons = [], departments = [], keys = new Set(), scan = null, busy = false } = {}) {
  const p = presetById(presets, presetId);
  if (!p || presetId === "blank") return "";
  const have = new Set(arr(departments).map((d) => String(d.name).toLowerCase()));
  const extra = arr(addons).filter((a) => !Array.isArray(a.presets) || a.presets.includes(presetId));
  const box = (d) => { const dup = have.has(String(d.name).toLowerCase()); return `<label class="hs-pick${dup ? " have" : ""}"><input type="checkbox" data-preset-key="${esc(d.id)}"${keys.has(d.id) && !dup ? " checked" : ""}${dup ? " disabled" : ""}><span aria-hidden="true">${esc(d.icon)}</span><span>${esc(d.name)}${dup ? " <small>already here</small>" : ""}</span></label>`; };
  const n = [...arr(p.departments), ...extra].filter((d) => keys.has(d.id) && !have.has(String(d.name).toLowerCase())).length;
  const data = scan?.data;
  return `<div class="hs-preset" data-preset-preview><div class="hs-picks">${arr(p.departments).map(box).join("")}</div>${extra.length ? `<h5>Add-ons</h5><div class="hs-picks">${extra.map(box).join("")}</div>` : ""}`
    + `<div class="hs-scan"><button type="button" class="btn sm" data-repo-scan${scan?.loading ? " disabled" : ""}>${scan?.loading ? "Looking at your folders…" : data ? "Scan again" : "Suggest folders from my project"}</button>${scan?.error ? `<span class="hs-bad">${esc(scan.error)}</span>` : data ? `<span>${scanSummary(data)}</span>` : `<span class="muted">Reads folder names on this PC only. No AI is used.</span>`}</div>`
    + (arr(data?.suggestions).length ? `<div class="hs-suggest" data-repo-suggestions>${data.suggestions.map((s, i) => `<span class="hs-chip"><code>${esc(s.path)}</code>${s.files != null && !s.scaffold ? ` ${int(s.files)} files` : ""}<button type="button" data-suggest-add="${i}" data-tip="Add as its own department">+</button></span>`).join("")}</div>` : "") + arr(data?.warnings).map((w) => `<div class="hs-warn">${esc(typeof w === "string" ? w : w?.message || "")}</div>`).join("")
    + `<button type="button" class="btn sm primary" data-preset-apply${n && !busy ? "" : " disabled"}>${n ? `Add ${n} ${n === 1 ? "department" : "departments"}` : "Pick at least one"}</button></div>`;
}

export function deptEditorHtml(d, { catalog = [], icons = [], specialties = [], studio = {}, warnings = [], ui = {}, others = [], first = false, last = false } = {}) {
  if (!d)
    return `<div class="hs-empty"><b>Pick a department</b><span>Choose one on the left, or add a new one.</span></div>`;
  const slot = slotOf(d);
  const s = d.leadStale ? null : d.leadSuggestion || null; /* the preview was made for the old specialty */
  const alt = suggestedSlot(s);
  const isNew = String(d.id).startsWith("new:");
  const owns = arr(d.owns);
  const archived = Boolean(d.archivedAt);
  const panel = ui.panel || null;
  const same = alt && slot && alt.providerId === slot.providerId && (alt.model || "") === (slot.model || "");
  const mode = (key, value, projectOn) => `<select data-dept-field="${key}" data-keep="${key}">${[["inherit", `Inherit (${projectOn ? "on" : "off"})`], ["on", "On"], ["off", "Off"]].map(([v, l]) => `<option value="${v}"${(value || "inherit") === v ? " selected" : ""}>${l}</option>`).join("")}</select>`;
  const mine = warnings.filter((w) => w.ids.includes(d.id));
  const otherOpts = (sel) => `<option value="">Choose a department</option>${others.map((o) => `<option value="${esc(o.id)}"${sel === o.id ? " selected" : ""}>${esc(o.icon || "")} ${esc(o.name)}</option>`).join("")}`;
  let sub = "";
  if (panel === "split") {
    const x = ui.split || {};
    const folders = x.owns || new Set();
    const mem = arr(x.memory);
    sub = `<div class="hs-panel" data-split-panel><h5>Split into a new department</h5><label class="field">New department name<input type="text" data-split-name data-keep="split-name" maxlength="80" value="${esc(x.name || "")}"></label><div class="hs-lbl">Folders that move</div>${owns.length ? owns.map((p) => `<label class="hs-pick"><input type="checkbox" data-split-own="${esc(p)}"${folders.has(p) ? " checked" : ""}><code>${esc(p)}</code></label>`).join("") : `<p class="muted">This department has no folders to move.</p>`}`
      + `<div class="hs-lbl">Memory that moves</div>${x.loading ? `<p class="muted">Loading memory…</p>` : x.error ? `<p class="hs-bad">${esc(x.error)}</p>` : mem.length ? mem.map((m) => `<label class="hs-pick"><input type="checkbox" data-split-mem="${esc(m.id)}"${x.memIds?.has(m.id) ? " checked" : ""}><span>${esc(m.text)}</span></label>`).join("") : `<p class="muted">No saved memory.</p>`}<div class="hs-acts"><button type="button" class="btn sm" data-panel="">Cancel</button><button type="button" class="btn sm primary" data-split-go${x.name?.trim() && folders.size && !ui.busy ? "" : " disabled"}>Split</button></div></div>`;
  } else if (panel === "merge") {
    sub = `<div class="hs-panel" data-merge-panel><h5>Merge into another department</h5><p class="muted">Its folders and memory move over, then ${esc(d.name)} is gone.</p><select data-merge-target data-keep="merge-target" aria-label="Merge into">${otherOpts(ui.mergeTarget)}</select><div class="hs-acts"><button type="button" class="btn sm" data-panel="">Cancel</button><button type="button" class="btn sm primary" data-merge-go${ui.mergeTarget && !ui.busy ? "" : " disabled"}>Merge</button></div></div>`;
  } else if (panel === "delete") {
    const n = int(d.memoryCount);
    const ok = !n || ui.deleteTarget || ui.discard;
    sub = `<div class="hs-panel" data-delete-panel><h5>Delete ${esc(d.name)}?</h5><p class="muted">Your project files are not touched.${n ? ` It has ${n} saved ${n === 1 ? "memory" : "memories"}: move them, or discard them.` : ""}</p>${n ? `<label class="field">Move its memory to<select data-delete-target data-keep="delete-target"${ui.discard ? " disabled" : ""}>${otherOpts(ui.deleteTarget)}</select></label><label class="hs-pick"><input type="checkbox" data-delete-discard${ui.discard ? " checked" : ""}> Discard the memory for good</label>` : ""}<div class="hs-acts"><button type="button" class="btn sm" data-panel="">Cancel</button><button type="button" class="btn sm danger" data-delete-go${ok && !ui.busy ? "" : " disabled"}>Delete</button></div></div>`;
  }
  return `<div class="hs-ed" data-dept-editor="${esc(d.id)}"><div class="hs-ed-top"><button type="button" class="hs-iconbtn" data-icon-toggle aria-expanded="${Boolean(ui.iconOpen)}" aria-label="Change icon">${esc(d.icon || "🐝")}</button><label class="field grow">Name<input type="text" data-dept-field="name" data-keep="name" maxlength="80" value="${esc(d.name)}" placeholder="e.g. Weather &amp; Atmosphere"></label></div>${ui.iconOpen ? iconPickerHtml({ icons, query: ui.iconQuery, current: d.icon }) : ""}`
    + `<label class="field">What it is responsible for<textarea data-dept-field="scope" data-keep="scope" rows="2" maxlength="2000">${esc(d.scope || "")}</textarea></label>`
    + `<div class="hs-lbl">Owned folders</div><div class="hs-chips">${owns.length ? chips(owns, "data-own-remove") : `<span class="muted">None yet. A department can only change files in its own folders.</span>`}</div><div class="hs-addrow"><input type="text" data-own-text data-keep="own-text" value="${esc(ui.ownText || "")}" placeholder="Source/Weather" aria-label="Add an owned folder"><button type="button" class="btn sm" data-own-add>Add folder</button></div>${ui.ownError ? `<div class="hs-err">${esc(ui.ownError)}</div>` : ""}${mine.map((w) => `<div class="${w.level === "error" ? "hs-err" : "hs-note"}" data-overlap="${w.level}">${esc(w.text)}</div>`).join("")}`
    + `<label class="field">Specialty<select data-dept-field="specialty" data-keep="specialty">${specialtyOptionsHtml(specialties, d)}</select><small>${esc(arr(specialties).find((x) => x.id === (d.specialty || (d.draft ? "" : d.effectiveSpecialty)))?.hint || "Decides which models are tried first")}. Models on SAVE or out of quota are skipped, and a Lead you pick below always wins.</small></label>`
    + `<div class="hs-row2"><label class="field">Lead<select data-dept-lead data-keep="lead">${leadOptionsHtml(catalog, slot, slot ? "" : s?.label || "")}</select></label><label class="field">Effort<select data-dept-effort data-keep="effort"${slot?.providerId ? "" : " disabled"}>${EFFORTS.map(([v, l]) => `<option value="${v}"${(slot?.effort || "") === v ? " selected" : ""}>${l}</option>`).join("")}</select></label></div>${d.leadStale && !slot ? `<div class="hs-note" data-lead-stale>The automatic Lead for this specialty is shown after you save.</div>` : ""}${s?.reason ? `<div class="hs-note">${esc(s.reason)}</div>` : ""}${s?.skippedNote ? `<div class="hs-note">${esc(s.skippedNote)}</div>` : ""}${alt && !same ? `<div class="hs-sugg" data-lead-suggestion><span>Suggested: <b>${esc(s.suggestedLabel || alt.model || alt.providerId)}</b>${s.suggestedReason ? ` <small>${esc(s.suggestedReason)}</small>` : ""}</span><button type="button" class="btn sm" data-lead-use>Use</button></div>` : ""}`
    + `<div class="hs-row2"><label class="field">Memory${mode("memoryMode", d.memoryMode, studio.memoryEnabled !== false)}</label><label class="field">🍯 Honey Climb${mode("climbMode", d.climbMode, Boolean(studio.honeyClimbEnabled))}</label></div><label class="hs-pick"><input type="checkbox" data-dept-field="pinned"${d.pinned ? " checked" : ""}> Keep near the top of the Bees panel</label>${ui.errors?.[d.id] ? `<div class="hs-err">${esc(ui.errors[d.id])}</div>` : ""}`
    + `<div class="hs-acts wrap">${isNew ? `<button type="button" class="btn sm danger" data-new-discard>Remove draft</button>` : `<button type="button" class="btn sm" data-move="-1" aria-label="Move up"${first ? " disabled" : ""}>↑</button><button type="button" class="btn sm" data-move="1" aria-label="Move down"${last ? " disabled" : ""}>↓</button><button type="button" class="btn sm" data-duplicate>Duplicate</button><button type="button" class="btn sm" data-panel="split">Split…</button><button type="button" class="btn sm" data-panel="merge"${others.length ? "" : " disabled"}>Merge…</button><button type="button" class="btn sm" data-archive>${archived ? "Bring back" : "Archive"}</button><button type="button" class="btn sm danger" data-panel="delete">Delete…</button>`}</div>${sub}</div>`;
}

/** v2.7.2: the server's STUDIO_LAUNCHES_PER_DEPT / STUDIO_MIN_LAUNCHES / STUDIO_MAX_LAUNCHES_CEILING in words (a test keeps them equal). */
export const LAUNCH_LIMIT_TEXT = "16 AI launches per department, 24 to 240 per job";

/** The whole dialog body. `m` is the plain state object createStudioSetup keeps. */
export function studioSetupHtml(m = {}) {
  const studio = m.studio || {};
  const list = arr(m.departments);
  const live = list.filter((d) => !d.archivedAt);
  const old = list.filter((d) => d.archivedAt);
  const ui = m.ui || {};
  const shown = [...live, ...(m.showArchived ? old : [])].filter((d) => deptMatches(d, m.query));
  const sel = list.find((d) => d.id === m.selected) || null;
  const warnings = overlapWarnings(live, studio.sharedPaths);
  const bad = new Set(warnings.filter((w) => w.level === "error").flatMap((w) => w.ids));
  const ws = studio.workspace === "in_place_checkpointed" ? 1 : 0;
  const presetId = m.presetId ?? studio.presetId ?? null;
  const idx = live.findIndex((d) => d.id === sel?.id);
  const nums = m.dirtyCount || 0;
  return `<header class="hs-shead"><div><h2>Hive Studio Setup${m.projectName ? ` — ${esc(m.projectName)}` : ""}</h2><p>Departments, workspace and opt-in tools for this project.</p></div><label class="hs-master">Hive Studio <input type="checkbox" class="sw" role="switch" data-cfg="enabled"${studio.enabled ? " checked" : ""}></label><button type="button" class="hs-x" data-setup-close aria-label="Close">×</button></header>`
    + `<div class="hs-sbody" data-keep-scroll="setup">${m.loadError ? `<div class="hs-err">${esc(m.loadError)} <button type="button" class="btn sm" data-setup-reload>Retry</button></div>` : ""}<div class="hs-row2 top"><section><h4>Preset</h4><div class="hs-seg wide" role="group" aria-label="Preset">${PRESET_PILLS.map(([id, label]) => `<button type="button" data-preset="${id}" class="${presetId === id ? "on" : ""}" aria-pressed="${presetId === id}">${label}</button>`).join("")}</div></section><section><h4>Workspace</h4><select data-cfg="workspace" data-keep="workspace" aria-label="Workspace">${WORKSPACES.map(([v, l], i) => `<option value="${v}"${i === ws ? " selected" : ""}>${l}</option>`).join("")}</select><small class="muted">${WORKSPACES[ws][2]}</small></section></div>`
    + (m.previewOpen ? presetPreviewHtml({ presetId, presets: m.presets, addons: m.addons, departments: list, keys: m.presetKeys, scan: m.scan, busy: ui.busy }) : "")
    + `<h4>Opt-in Studio switches</h4><div class="hs-switches">${SWITCHES.map(([k, l, h]) => sw(`data-cfg="${k}"`, k === "memoryEnabled" ? studio.memoryEnabled !== false : studio[k], l, h)).join("")}</div>`
    + `<details class="hs-shared"${m.sharedOpen ? " open" : ""} data-shared><summary>Shared folders only the Queen may change (${arr(studio.sharedPaths).length})</summary><div class="hs-chips">${chips(arr(studio.sharedPaths), "data-shared-remove") || `<span class="muted">None.</span>`}</div><div class="hs-addrow"><input type="text" data-shared-text data-keep="shared-text" value="${esc(m.sharedText || "")}" placeholder="Config" aria-label="Add a shared folder"><button type="button" class="btn sm" data-shared-add>Add folder</button></div></details>`
    + `<div class="hs-dhead"><h4>Departments (${live.length})</h4><span class="hs-bar-sp"></span>${old.length ? `<button type="button" class="hs-link" data-archived-toggle aria-pressed="${Boolean(m.showArchived)}">${m.showArchived ? "Hide" : "Show"} archived (${old.length})</button>` : ""}<button type="button" class="btn sm" data-dept-add>+ Add Department</button></div>`
    + (live.length > SOFT_HINT_ABOVE && !m.hintDismissed ? `<div class="hs-hint" data-soft-hint><span>${live.length} departments is fine. If the Queen starts picking the wrong one, merging a few small ones helps.</span><button type="button" data-hint-dismiss aria-label="Dismiss">×</button></div>` : "")
    + `<div class="hs-md"><div class="hs-list">${list.length > DEPT_SEARCH_MIN || m.query ? `<input type="search" data-dept-query data-keep="dept-query" value="${esc(m.query || "")}" placeholder="Search departments…" aria-label="Search departments" autocomplete="off" spellcheck="false">` : ""}<div class="hs-rows" data-keep-scroll="depts" role="group" aria-label="Departments">${shown.map((d) => `<button type="button" class="hs-row${d.id === m.selected ? " on" : ""}${d.archivedAt ? " old" : ""}" data-dept-row="${esc(d.id)}" aria-pressed="${d.id === m.selected}"><span aria-hidden="true">${esc(d.icon || "🐝")}</span><span class="t"><b>${esc(d.name || "New department")}</b><small>${d.archivedAt ? "Archived" : arr(d.owns).length ? esc(d.owns.join(", ")) : "No folders yet"}</small></span>${bad.has(d.id) || ui.errors?.[d.id] ? `<i class="hs-dot bad" data-tip="Needs a fix"></i>` : d.draft ? `<i class="hs-dot warn" data-tip="Not saved yet"></i>` : ""}</button>`).join("") || `<div class="muted hs-none">${m.loading ? "Loading…" : m.query ? "Nothing matches." : "No departments yet. Pick a preset or add one."}</div>`}</div></div>`
    + `<div class="hs-detail">${deptEditorHtml(sel, { catalog: m.catalog, icons: m.icons, specialties: m.specialties, studio, warnings, ui, others: live.filter((d) => d.id !== sel?.id && !String(d.id).startsWith("new:")), first: idx <= 0, last: idx === live.length - 1 })}</div></div></div>`
    + `<footer class="hs-sfoot"><span class="muted">Hard limits: ${LAUNCH_LIMIT_TEXT} · 85% Lead cap · ${ws ? "1 writer per project" : "1 writer per worktree"}</span><span class="hs-bar-sp"></span>${ui.message ? `<span class="hs-bad" role="alert">${esc(ui.message)}</span>` : ""}<button type="button" class="btn sm" data-methods-upgrade>Audit &amp; Upgrade Methods</button><button type="button" class="btn" data-setup-close>Cancel</button><button type="button" class="btn primary" data-setup-save${ui.busy ? " disabled" : ""}>${ui.busy ? "Working…" : `Save Studio${nums ? ` (${nums})` : ""}`}</button></footer>`;
}

/** Server error -> one readable sentence (ownership conflicts carry their own messages). */
export function studioError(e) {
  const d = e?.data || {};
  const list = arr(d.errors).map((x) => x?.message).filter(Boolean);
  if (list.length) return list.join(" ");
  return { department_busy: "This department is working right now. Stop its job first.", name_required: "Give the department a name.", memory_needs_destination: "Choose where its memory goes first." }[d.error] || d.message || e?.message || "That did not work";
}

/** A running job must be finished or parked before Studio is switched off or its workspace changes. -> "finish" | "park" | null */
export function askMidJob(modal, { overlay = false, what = "Studio" } = {}) {
  return new Promise((resolve) => {
    const { back, close } = modal(`<div class="modal small"><h3>A Studio job is running</h3><p class="modal-text">${esc(what)} can change now. What should happen to the running job?</p><div class="set-actions"><button type="button" class="btn" data-x>Cancel</button><button type="button" class="btn" data-mid="park">Park it</button><button type="button" class="btn primary" data-mid="finish">Let it finish</button></div></div>`, { overlay, onDismiss: () => resolve(null) });
    back.querySelector("[data-x]").onclick = () => {
      close();
      resolve(null);
    };
    for (const b of back.querySelectorAll("[data-mid]")) b.onclick = () => {
      close();
      resolve(b.dataset.mid);
    };
    back.querySelector("[data-mid='finish']").focus();
  });
}

const EDITABLE = ["name", "icon", "scope", "owns", "specialty", "leadSlot", "memoryMode", "climbMode", "pinned"];
/**
 * deps: { modal, confirmBox, toast, api, apiPatch, apiDelete, storage, getCatalog(), getContext() -> { projectId, projectName,
 * studio, summary }, isJobLive(), onSaved(projectId) }. -> { open({ deptId, add }), isOpen }
 */
export function createStudioSetup({ modal, confirmBox, toast, api, apiPatch, apiDelete, storage = null, getCatalog = () => [], getContext, isJobLive = () => false, onSaved = () => {} }) {
  let session = null; // one open dialog

  function open({ deptId = null, add = false } = {}) {
    const c = getContext();
    if (!c?.projectId) {
      toast("Open a project first", { ms: 2000 });
      return false;
    }
    // v2.6.1: a dialog that was replaced in #modalBack (Settings, a chat import) is over, whoever replaced it
    if (session) { if (session.live()) { session.focus(deptId, add); return true; } session.end(); }
    const pid = c.projectId;
    const P = encodeURIComponent(pid);
    let server = arr(c.summary?.departments);
    let base = { ...(c.studio || {}) };
    const cfg = {};
    const drafts = new Map();
    let news = [];
    let seq = 0;
    let closed = false;
    const m = { projectName: c.projectName, presets: {}, addons: [], icons: [], specialties: [], catalog: getCatalog(), selected: deptId, query: "", presetKeys: new Set(), previewOpen: false, presetId: null, scan: null, loading: true, showArchived: false, ui: { errors: {} }, hintDismissed: false };
    try { m.hintDismissed = storage?.getItem(HINT_KEY) === "1"; } catch { /* show it */ }
    const { back, close } = modal(`<div class="modal hs-setup" aria-label="Hive Studio Setup"></div>`, { onDismiss: () => end() }); const el = back.querySelector(".hs-setup");
    const merged = () => [...server.map((d) => (drafts.has(d.id) ? { ...d, leadSlot: slotOf(d), ...drafts.get(d.id), draft: true, leadStale: "specialty" in drafts.get(d.id) && (drafts.get(d.id).specialty || null) !== (d.specialty || null) } : d)), ...news];
    const find = (id) => merged().find((d) => d.id === id) || null;
    const dirty = () => Object.keys(cfg).length + drafts.size + news.length;
    const render = () => {
      if (closed) return;
      const list = merged();
      if (!list.some((d) => d.id === m.selected)) m.selected = list.find((d) => !d.archivedAt)?.id || null;
      paint(el, studioSetupHtml({ ...m, studio: { ...base, ...cfg }, departments: list, dirtyCount: dirty() }));
    };
    const select = (id) => {
      m.selected = id;
      m.ui = { errors: m.ui.errors, busy: m.ui.busy };
    };
    const edit = (id, patch) => {
      const n = news.find((d) => d.id === id);
      if (n) Object.assign(n, patch); else drafts.set(id, { ...(drafts.get(id) || {}), ...patch });
      delete m.ui.errors[id];
      m.ui.message = "";
    };
    const addDraft = (f = {}) => {
      const d = { id: `new:${++seq}`, name: "", icon: "🐝", scope: "", owns: [], specialty: null, leadSlot: null, memoryMode: "inherit", climbMode: "inherit", pinned: false, sort: 1e6 + seq, draft: true, ...f };
      news.push(d);
      m.query = "";
      select(d.id);
      render();
      el.querySelector('[data-keep="name"]')?.focus();
    };
    function end() {
      closed = true;
      session = null;
      window.removeEventListener("keydown", onEsc, true);
    }
    const finish = () => {
      end();
      close();
    };
    async function tryClose() {
      if (dirty() && !(await confirmBox({ title: "Discard your changes?", text: "The edits in Studio Setup were not saved.", ok: "Discard", overlay: true })))
        return;
      if (!closed) finish();
    }
    // Esc closes the innermost thing first and never drops unsaved edits silently
    function onEsc(e) {
      if (e.key !== "Escape" || e.defaultPrevented || overlayAbove(el) || !el.isConnected) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (m.ui.iconOpen) {
        m.ui.iconOpen = false;
        render();
        el.querySelector("[data-icon-toggle]")?.focus();
      } else if (m.ui.panel) {
        m.ui.panel = null;
        render();
      } else tryClose();
    }
    window.addEventListener("keydown", onEsc, true);
    back.onmousedown = (e) => { if (e.target === back) tryClose(); };
    session = { live: () => el.isConnected && !back.hidden, end, focus(id, wantNew) { if (wantNew) addDraft(); else if (id) { select(id); render(); } } };

    async function reload() {
      m.loadError = "";
      const [d, s, p] = await Promise.allSettled([api(`/api/v2/studio/departments?projectId=${P}&includeArchived=1`), api(`/api/v2/studio/summary?projectId=${P}`), Object.keys(m.presets).length ? Promise.resolve(null) : api("/api/v2/studio/presets")]);
      if (closed) return;
      if (s.status === "fulfilled" && s.value?.studio) base = { ...s.value.studio };
      const extra = new Map(arr(s.value?.summary?.departments || getContext().summary?.departments).map((x) => [x.id, x]));
      if (d.status === "fulfilled")
        server = arr(d.value?.departments).map((x) => ({ ...(extra.get(x.id) || {}), ...x, leadSuggestion: x.leadSuggestion || extra.get(x.id)?.leadSuggestion || null, memoryCount: x.memoryCount ?? extra.get(x.id)?.memoryCount ?? 0 })).sort((a, b) => (a.sort || 0) - (b.sort || 0));
      if (p.status === "fulfilled" && p.value) {
        m.presets = p.value.presets || {};
        m.addons = arr(p.value.addons);
        m.icons = arr(p.value.icons);
        m.specialties = arr(p.value.specialties);
      }
      const failed = [d, s, p].find((x) => x.status === "rejected"); if (failed) m.loadError = `Some of the setup could not be loaded: ${failed.reason?.message || "server error"}`;
      m.loading = false;
      for (const id of [...drafts.keys()]) if (!server.some((x) => x.id === id)) drafts.delete(id);
      render();
    }
    /** Run one structural server action, then re-read the list. */
    async function act(fn, okText, { then } = {}) {
      if (m.ui.busy) return;
      m.ui.busy = true;
      m.ui.message = "";
      render();
      let r = null;
      let ok = false;
      try {
        r = await fn();
        ok = true;
      } catch (e) {
        m.ui.message = studioError(e);
      }
      m.ui.busy = false;
      if (ok) {
        m.ui = { errors: m.ui.errors };
        then?.(r);
        toast(okText, { ms: 1800 });
        onSaved(pid);
        await reload();
      } else render();
    }
    async function save() {
      if (m.ui.busy) return;
      const all = merged();
      m.ui.errors = {};
      m.ui.message = "";
      for (const d of all)
        if (d.draft && !String(d.name || "").trim()) m.ui.errors[d.id] = "Give the department a name.";
      const clash = overlapWarnings(all, cfg.sharedPaths ?? base.sharedPaths).filter((w) => w.level === "error" && w.ids.some((id) => Array.isArray(drafts.get(id)?.owns) || id.startsWith("new:")));
      for (const w of clash) for (const id of w.ids) m.ui.errors[id] ||= w.text;
      if (Object.keys(m.ui.errors).length) {
        m.ui.message = "Fix the marked departments first.";
        m.selected = Object.keys(m.ui.errors)[0];
        render();
        return;
      }
      let midJobAction;
      if (isJobLive() && ("workspace" in cfg || cfg.enabled === false)) {
        midJobAction = await askMidJob(modal, { overlay: true, what: "enabled" in cfg ? "Hive Studio" : "The workspace" });
        if (!midJobAction) return;
      }
      m.ui.busy = true;
      render();
      let cfgError = "";
      let pending = false;
      if (Object.keys(cfg).length) { const patch = { ...cfg }; try { pending = (await api("/api/v2/studio/config", { projectId: pid, patch, ...(midJobAction ? { midJobAction } : {}) }))?.pending === true; if (!pending) base = { ...base, ...patch }; for (const k of Object.keys(patch)) if (cfg[k] === patch[k]) delete cfg[k]; } catch (e) { cfgError = studioError(e); } }
      const pick = (d) => Object.fromEntries(EDITABLE.filter((k) => k in d).map((k) => [k, typeof d[k] === "string" ? d[k].trim() : d[k]]));
      // folders that are given up go first, so moving one between two departments never trips the overlap check
      const gives = (id) => (Array.isArray(drafts.get(id)?.owns) && arr(server.find((d) => d.id === id)?.owns).some((p) => !drafts.get(id).owns.includes(p)) ? 0 : 1);
      let work = [...[...drafts.keys()].sort((a, b) => gives(a) - gives(b)).map((id) => ({ id })), ...news.map((d) => ({ id: d.id, fresh: d }))];
      for (let pass = 0; pass < 2 && work.length; pass++) {
        const left = [];
        for (const w of work) {
          try {
            if (w.fresh) {
              await api("/api/v2/studio/departments", { projectId: pid, ...pick(w.fresh) });
              news = news.filter((d) => d.id !== w.id);
            } else {
              const sent = pick(drafts.get(w.id));
              await apiPatch(`/api/v2/studio/departments/${encodeURIComponent(w.id)}`, sent);
              drafts.delete(w.id);
            }
            delete m.ui.errors[w.id];
          } catch (e) {
            m.ui.errors[w.id] = studioError(e);
            left.push(w);
          }
        }
        work = left;
      }
      onSaved(pid);
      m.ui.busy = false;
      if (!cfgError && !work.length) {
        toast(pending ? "Saved. The Studio switches change as soon as the running step has ended." : "Studio saved", { ms: pending ? 3500 : 1800 });
        if (!closed) finish();
        return;
      }
      m.ui.message = cfgError || `${work.length} ${work.length === 1 ? "department was" : "departments were"} not saved.`;
      if (work.length) m.selected = work[0].id;
      const keep = { ...m.ui };
      await reload();
      m.ui = { ...m.ui, ...keep };
      render();
    }
    async function openSplit(id) {
      const x = { name: "", owns: new Set(), memIds: new Set(), memory: [], loading: true };
      m.ui.panel = "split";
      m.ui.split = x;
      render();
      try {
        x.memory = arr((await api(`/api/v2/studio/departments/${encodeURIComponent(id)}/detail`))?.memory).filter((e) => !e.supersededBy);
      } catch (e) {
        x.error = `Memory could not be loaded: ${e.message}`;
      }
      x.loading = false;
      if (m.ui.split === x) render();
    }
    const inside = (p, folder) => {
      const a = cleanFolder(p).toLowerCase();
      const b = cleanFolder(folder).toLowerCase();
      return Boolean(b) && (a === b || a.startsWith(`${b}/`));
    };
    const addOwn = () => {
      const d = find(m.selected);
      const p = cleanFolder(m.ui.ownText);
      if (!d) return;
      if (!p) {
        m.ui.ownError = "Use a folder inside the project, like Source/Weather.";
        render();
        return;
      }
      m.ui.ownError = "";
      m.ui.ownText = "";
      if (!arr(d.owns).some((x) => x.toLowerCase() === p.toLowerCase())) edit(d.id, { owns: [...arr(d.owns), p] });
      render();
    };
    const addShared = () => {
      const p = cleanFolder(m.sharedText);
      if (!p) return;
      const cur = arr(cfg.sharedPaths ?? base.sharedPaths);
      m.sharedText = "";
      if (!cur.some((x) => x.toLowerCase() === p.toLowerCase())) cfg.sharedPaths = [...cur, p];
      render();
    };

    const onText = (t) => {
      const f = t.dataset.deptField;
      const val = t.value;
      if (f === "name" || f === "scope") {
        edit(m.selected, { [f]: val });
        return true;
      }
      if (t.matches("[data-dept-query]")) m.query = val;
      else if (t.matches("[data-icon-query]")) m.ui.iconQuery = val;
      else if (t.matches("[data-own-text]")) {
        m.ui.ownText = val;
        m.ui.ownError = "";
      } else if (t.matches("[data-shared-text]")) m.sharedText = val;
      else if (t.matches("[data-split-name]")) m.ui.split.name = val;
      else return false;
      return true;
    };
    el.addEventListener("input", (e) => {
      if (e.target.matches("select, [type=checkbox]")) return;
      if (onText(e.target) && !e.isComposing) render();
    });
    el.addEventListener("compositionend", () => render());
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      if (e.target.matches("[data-own-text]")) {
        e.preventDefault();
        addOwn();
      } else if (e.target.matches("[data-shared-text]")) {
        e.preventDefault();
        addShared();
      }
    });
    el.addEventListener("change", (e) => {
      const t = e.target;
      const d = find(m.selected);
      if (t.dataset.cfg) {
        const k = t.dataset.cfg;
        const v = t.type === "checkbox" ? t.checked : t.value;
        const was = k === "memoryEnabled" ? base[k] !== false : k === "workspace" ? base[k] || "isolated_worktrees" : Boolean(base[k]);
        if (v === was) delete cfg[k]; else cfg[k] = v;
      } else if (t.dataset.presetKey) {
        if (t.checked) m.presetKeys.add(t.dataset.presetKey); else m.presetKeys.delete(t.dataset.presetKey);
      } else if (d && ["memoryMode", "climbMode"].includes(t.dataset.deptField))
        edit(d.id, { [t.dataset.deptField]: t.value });
      else if (d && t.dataset.deptField === "specialty") edit(d.id, { specialty: t.value || null });
      else if (d && t.dataset.deptField === "pinned") edit(d.id, { pinned: t.checked });
      else if (d && t.matches("[data-dept-lead]")) {
        const [providerId, ...rest] = t.value.split("::");
        edit(d.id, { leadSlot: t.value ? { providerId, model: rest.join("::"), effort: slotOf(d)?.effort || "" } : null });
      } else if (d && t.matches("[data-dept-effort]") && slotOf(d))
        edit(d.id, { leadSlot: { ...slotOf(d), effort: t.value } });
      else if (t.dataset.splitOwn) {
        const x = m.ui.split;
        if (t.checked) x.owns.add(t.dataset.splitOwn); else x.owns.delete(t.dataset.splitOwn);
        x.memIds = new Set(x.memory.filter((e2) => arr(e2.paths).some((p) => [...x.owns].some((o) => inside(p, o)))).map((e2) => e2.id));
      } else if (t.dataset.splitMem) {
        if (t.checked) m.ui.split.memIds.add(t.dataset.splitMem); else m.ui.split.memIds.delete(t.dataset.splitMem);
      } else if (t.matches("[data-merge-target]")) m.ui.mergeTarget = t.value;
      else if (t.matches("[data-delete-target]")) m.ui.deleteTarget = t.value;
      else if (t.matches("[data-delete-discard]")) m.ui.discard = t.checked;
      else return;
      render();
    });
    el.addEventListener("click", async (e) => {
      const at = (s) => e.target.closest(s);
      const d = find(m.selected);
      const D = d ? `/api/v2/studio/departments/${encodeURIComponent(d.id)}` : "";
      if (at("[data-setup-close]")) {
        tryClose();
        return;
      }
      if (at("[data-methods-upgrade]")) { window.HivemindMethodsUpgrade?.openAuditUpgradeModal?.({ projectId: pid, projectName: c.projectName || "", modal, api, onUpgraded: () => onSaved(pid) }); return; }
      if (at("[data-setup-save]")) {
        save();
        return;
      }
      if (at("[data-setup-reload]")) {
        m.loading = true;
        render();
        reload();
        return;
      }
      if (at("[data-shared] > summary")) {
        e.preventDefault();
        m.sharedOpen = !m.sharedOpen;
        render();
        return;
      }
      const pr = at("[data-preset]");
      if (pr) {
        const id = pr.dataset.preset;
        m.previewOpen = !(m.previewOpen && m.presetId === id);
        m.presetId = id;
        m.presetKeys = new Set(arr(presetById(m.presets, id)?.departments).map((x) => x.id));
        if (id === "blank" && base.presetId !== "blank") cfg.presetId = "blank"; else delete cfg.presetId;
        render();
        return;
      }
      if (at("[data-repo-scan]")) {
        m.scan = { loading: true, data: m.scan?.data || null };
        render();
        try {
          m.scan = { data: await api("/api/v2/studio/suggest-from-repo", { projectId: pid }) };
        } catch (err) {
          m.scan = { error: `The scan failed: ${err.message}` };
        }
        render();
        return;
      }
      const sg = at("[data-suggest-add]");
      if (sg) {
        const s = m.scan?.data?.suggestions?.[Number(sg.dataset.suggestAdd)];
        if (s) addDraft({ name: s.name || s.path.split("/").pop(), owns: [s.path] });
        return;
      }
      if (at("[data-preset-apply]")) {
        const have = new Set(server.map((x) => String(x.name).toLowerCase()));
        const tpl = [...arr(presetById(m.presets, m.presetId)?.departments), ...m.addons];
        const keys = [...m.presetKeys].filter((k) => {
          const t = tpl.find((x) => x.id === k);
          return t && !have.has(String(t.name).toLowerCase());
        });
        act(() => api("/api/v2/studio/apply-preset", { projectId: pid, presetId: m.presetId, selectedKeys: keys, repoScan: m.scan?.data || null }), "Departments added", { then: () => { m.previewOpen = false; } });
        return;
      }
      if (at("[data-dept-add]")) {
        addDraft();
        return;
      }
      if (at("[data-archived-toggle]")) {
        m.showArchived = !m.showArchived;
        render();
        return;
      }
      if (at("[data-hint-dismiss]")) {
        m.hintDismissed = true;
        try { storage?.setItem(HINT_KEY, "1"); } catch { /* this time only */ }
        render();
        return;
      }
      const rowBtn = at("[data-dept-row]");
      if (rowBtn) {
        select(rowBtn.dataset.deptRow);
        render();
        return;
      }
      const sr = at("[data-shared-remove]");
      if (sr) {
        cfg.sharedPaths = arr(cfg.sharedPaths ?? base.sharedPaths).filter((p) => p !== sr.dataset.sharedRemove);
        render();
        return;
      }
      if (at("[data-shared-add]")) {
        addShared();
        return;
      }
      if (!d) return;
      if (at("[data-icon-toggle]")) {
        m.ui.iconOpen = !m.ui.iconOpen;
        m.ui.iconQuery = "";
        render();
        el.querySelector("[data-icon-query]")?.focus();
        return;
      }
      const ic = at("[data-icon]");
      if (ic) {
        edit(d.id, { icon: ic.dataset.icon });
        m.ui.iconOpen = false;
        render();
        el.querySelector("[data-icon-toggle]")?.focus();
        return;
      }
      const or = at("[data-own-remove]");
      if (or) {
        edit(d.id, { owns: arr(d.owns).filter((p) => p !== or.dataset.ownRemove) });
        render();
        return;
      }
      if (at("[data-own-add]")) {
        addOwn();
        return;
      }
      if (at("[data-lead-use]")) {
        edit(d.id, { leadSlot: suggestedSlot(d.leadSuggestion) });
        render();
        return;
      }
      if (at("[data-new-discard]")) {
        news = news.filter((x) => x.id !== d.id);
        render();
        return;
      }
      if (at("[data-duplicate]")) {
        addDraft({ name: `${d.name} copy`.slice(0, 80), icon: d.icon, scope: d.scope, specialty: d.specialty || null, leadSlot: slotOf(d), memoryMode: d.memoryMode, climbMode: d.climbMode, pinned: d.pinned });
        return;
      } // folders stay with the original: one owner per folder
      const mv = at("[data-move]");
      if (mv) {
        const ids = server.filter((x) => !x.archivedAt).map((x) => x.id);
        const i = ids.indexOf(d.id);
        const j = i + Number(mv.dataset.move);
        if (i < 0 || j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        act(() => api("/api/v2/studio/departments/reorder", { projectId: pid, orderedIds: ids }), "Order saved");
        return;
      }
      const pn = at("[data-panel]");
      if (pn) {
        const p = pn.dataset.panel || null;
        if (p === "split" && drafts.has(d.id)) {
          m.ui.message = "Save your edits to this department first.";
          render();
          return;
        }
        m.ui.message = "";
        if (p === "split") openSplit(d.id);
        else {
          m.ui.panel = p;
          m.ui.mergeTarget = "";
          m.ui.deleteTarget = "";
          m.ui.discard = false;
          render();
        }
        return;
      }
      if (at("[data-archive]")) {
        act(() => apiPatch(D, { archived: !d.archivedAt }), d.archivedAt ? `${d.name} is back` : `${d.name} archived`);
        return;
      }
      if (at("[data-split-go]")) {
        const x = m.ui.split;
        act(() => api(`${D}/split`, { newName: x.name.trim(), newIcon: d.icon, newScope: "", moveOwns: [...x.owns], moveMemoryIds: [...x.memIds] }), "Department split", { then: (r) => { if (r?.child?.id)
          m.selected = r.child.id; } });
        return;
      }
      if (at("[data-merge-go]")) {
        const target = m.ui.mergeTarget;
        act(() => api(`${D}/merge`, { targetDeptId: target }), "Departments merged", { then: () => {
          drafts.delete(d.id);
          m.selected = target;
        } });
        return;
      }
      if (at("[data-delete-go]")) {
        const body = m.ui.discard ? { discardMemory: true } : m.ui.deleteTarget ? { mergeIntoDeptId: m.ui.deleteTarget } : {};
        act(() => apiDelete(D, body), `${d.name} deleted`, { then: () => drafts.delete(d.id) });
      }
    });
    if (add) addDraft(); else render();
    reload();
    return true;
  }
  return { open, get isOpen() { return Boolean(session); } };
}
