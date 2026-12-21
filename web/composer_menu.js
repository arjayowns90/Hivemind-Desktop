import { splitLead, joinLead, PROVIDER_PILLS, EFFORT_CMDS } from "./commands_strip.js";
import { openSketchpad } from "./sketchpad.js";
import { beeSections, beeName } from "./bees_panel.js";
import { cliBadgeHtml } from "./cli_icons.js";

const modes = {
  review: ["🔒", "Review", "Request Review", "Approve every worker dispatch & edit plan before anything runs."],
  turbo: ["🛡", "Turbo", "Turbo", "Run worker dispatches and edits automatically without pausing."],
  readonly: ["👁", "Read-Only", "Read-Only", "Answers and analysis only — blocks all edits and mutating worker runs in this conversation."]
};
const research = { webSearch: "🌐 Web search", deepResearch: "🔬 Deep research" };
const efforts = { "/low": "Low", "/med": "Med", "/high": "High", "/extra": "Extra" };

// ---- v1.2.6 grouped CLI -> Models picker (per-thread pinned Direct model)
export const QUEEN_OPTION = "👑 Queen Bee (Hive Mode)";
export const EFFORT_LABELS = Object.freeze({ low: "Low", medium: "Med", high: "High", xhigh: "Extra" });
export const EFFORT_BY_CMD = Object.freeze({ "/low": "low", "/med": "medium", "/high": "high", "/extra": "xhigh" });
/** Picker sections: installed / reachable CLIs only, each with its selectable (available) models. */
export function pickerGroups(catalog) {
  return (Array.isArray(catalog) ? catalog : [])
    .filter((g) => g && g.available && Array.isArray(g.models) && g.models.some((m) => m && m.available))
    .map((g) => ({ ...g, models: g.models.filter((m) => m && m.available) }));
}
/** Is catalog model m the thread's pinned directModel? */
export function isPinnedModel(dm, m) { return Boolean(dm && m) && dm.providerId === m.providerId && (dm.model || "") === (m.model || ""); }
/** The catalog entry of a pinned directModel (or null). */
export function catalogEntry(catalog, dm) {
  for (const g of Array.isArray(catalog) ? catalog : []) for (const m of g?.models || []) if (isPinnedModel(dm, m)) return { ...m, icon: g.icon, cliLabel: g.label };
  return null;
}
/** The directModel PATCH body for a picked catalog model (keeps the current pinned effort when the new model supports it). */
export function directModelPick(m, current = null) {
  const effort = m.efforts?.length ? (m.efforts.includes(current?.effort) ? current.effort : (m.defaultEffort || m.efforts[0])) : null;
  return { providerId: m.providerId, model: m.model || "", effort };
}

/** v1.2.2 Direct Bee Steering modes per bee section. */
export const STEER_LABELS = Object.freeze({ append: "Append to brief", followup: "Queue follow-up", interrupt: "Interrupt & steer" });
export const DRAFT_LABEL = "📝 Draft to notes.md";

/** Short display name for a bee in the steer dropdown / pill (v1.2.15: the same readable name as the Bees panel). */
export function beeDisplayName(w, _shortName = (p) => p) {
  if (!w) return "";
  return beeName(w);
}

/** Steerable bees: [{ w, kind: "queued" | "buzzing" }] (queued first, in queue order). */
export function steerableBees(workers) {
  const { queued, buzzing } = beeSections(workers || []);
  const hive = (w) => w.role !== "direct"; // v1.2.6: a Direct chat is steered by sending the next message in its thread
  return [...queued.filter(hive).map((w) => ({ w, kind: "queued" })), ...buzzing.filter(hive).map((w) => ({ w, kind: "buzzing" }))];
}

/**
 * Model pill text for the composer: Queen / worker model, or the steered bee ("⏳ name" queued, "🐝 name" buzzing).
 * Returns [icon, label].
 */
export function modelPillLabel({ steer = null, model = null, effortLabel = "", draft = false } = {}) {
  if (steer) return [steer.kind === "queued" ? "⏳" : "🐝", steer.name];
  const label = [model || "Queen", effortLabel].filter(Boolean).join(" · ") + (draft && model ? " · 📝" : "");
  return [model ? "◈" : "👑", label];
}

/** Request for a steer send: { path, body } (append for queued bees, followup / interrupt for buzzing ones). */
export function steerRequest(steer, text, attachments = []) {
  const mode = steer.kind === "queued" ? "append" : (steer.mode === "interrupt" ? "interrupt" : "followup");
  const atts = Array.isArray(attachments) && attachments.length ? { attachments } : {};
  return { path: `/api/workers/${encodeURIComponent(steer.workerId)}/steer`, body: { mode, text, ...atts } };
}

export function groupThreadsByOrigin(threads) {
  const native = [], groups = new Map();
  for (const thread of threads) {
    if (!thread.importedFrom) { native.push(thread); continue; }
    const origin = thread.importedFrom;
    if (!groups.has(origin)) groups.set(origin, []);
    groups.get(origin).push(thread);
  }
  return { native, groups };
}

export function createComposerMenu({ $, api, S, settings, project, thread, setPermission, setDirectModel = async () => {}, attach, pickFiles = null, applyExtensions, openSlash, openSketch = null, toast, shortName = (p) => p, onRelayChange = () => {} }) {
  const pop = $("#composerMenu"), composer = $("#composer");
  const flags = { webSearch: false, deepResearch: false };
  // v1.2.2 relay state: Draft-to-notes.md (non-Queen model only) and the bee being steered (null = normal chat).
  const relay = { draft: false, steer: null };
  let panel = "", sequence = 0;
  const syncExpanded = () => {
    $("#btnModel")?.setAttribute("aria-expanded", String(panel === "model"));
    $("#btnPermissions")?.setAttribute("aria-expanded", String(panel === "permission"));
  };
  const close = () => { panel = ""; sequence++; pop.hidden = true; syncExpanded(); };
  function start(name, title, right = false) {
    sequence++; panel = name; pop.replaceChildren(); pop.hidden = false;
    $("#slashPop").hidden = true;
    pop.classList.toggle("right", right);
    pop.classList.toggle("model-pop", name === "model");
    const h = document.createElement("strong"); h.textContent = title; pop.append(h);
    syncExpanded();
  }
  function button(label, fn, hint = "", parent = pop) {
    const b = document.createElement("button"); b.type = "button"; b.textContent = label;
    if (hint) { const small = document.createElement("small"); small.textContent = hint; b.append(small); }
    b.onclick = async () => {
      b.disabled = true;
      try { await fn(); } catch (e) { toast(e.message, { error: true }); } finally { b.disabled = false; }
    };
    parent.append(b); return b;
  }
  function changed() { composer.focus(); composer.dispatchEvent(new Event("input", { bubbles: true })); }
  function insert(value) {
    close();
    const pad = composer.selectionStart && !/\s$/.test(composer.value.slice(0, composer.selectionStart)) ? " " : "";
    composer.setRangeText(pad + value + " ", composer.selectionStart, composer.selectionEnd, "end");
    changed();
  }
  function pill(id, icon, label) {
    const b = $(id);
    b.replaceChildren();
    const ico = document.createElement("span");
    ico.className = "cp-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = icon;
    const span = document.createElement("span");
    span.className = "cp-lbl";
    span.textContent = label;
    const caret = document.createElement("span");
    caret.className = "cp-caret";
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "▾";
    b.append(ico, span, caret);
    b.title = label;
  }
  function sync() {
    const lead = splitLead(composer.value);
    const command = S.st?.slashCommands?.find(r => r.cmd === lead.prov);
    const model = PROVIDER_PILLS.find(([cmd,,id]) => cmd === lead.prov || id === command?.provider)?.[1] || ({ aider: "Aider", opencode: "OpenCode" })[command?.provider] || lead.prov;
    // A steered bee that finished (or vanished) drops back to normal chat; Draft needs a non-Queen model.
    if (relay.steer) {
      const live = steerableBees(S.st?.workers).find((b) => b.w.id === relay.steer.workerId);
      if (!live) { relay.steer = null; showFlags(); onRelayChange(); }
      else if (live.kind !== relay.steer.kind) { relay.steer = { ...relay.steer, kind: live.kind, mode: live.kind === "queued" ? "append" : "followup" }; showFlags(); onRelayChange(); }
    }
    // v1.2.6: no one-shot slash typed -> the thread's pinned Direct model (it stays on #btnModel across every turn)
    const dm = thread()?.directModel || null;
    const shown = model || (dm ? dm.label || dm.model || dm.providerId : null);
    if (relay.draft && !shown) { relay.draft = false; showFlags(); onRelayChange(); }
    const effortLabel = efforts[lead.effort] || (model ? (command?.provider === "fable" ? "High" : "Med") : (dm ? EFFORT_LABELS[dm.effort] || "" : ""));
    const [icon, label] = modelPillLabel({ steer: relay.steer, model: shown, draft: relay.draft, effortLabel });
    pill("#btnModel", icon, label);
    $("#btnModel").classList.toggle("steering", Boolean(relay.steer));
    $("#btnModel").classList.toggle("drafting", relay.draft);
    $("#btnModel").classList.toggle("pinned", Boolean(dm && !model && !relay.steer));
    const mode = modes[thread()?.permissionMode || S.st?.settings?.safety?.defaultPermissionMode] || modes.turbo;
    pill("#btnPermissions", mode[0], mode[1]);
  }
  function setLead(key, value) {
    composer.value = joinLead({ ...splitLead(composer.value), [key]: value });
    changed(); modelPanel();
  }
  function setSteer(next) {
    relay.steer = next; if (next) relay.draft = false;
    showFlags(); sync(); onRelayChange();
  }
  /** Select a queued / buzzing bee as the composer's send target (Bees panel "Steer / Follow-up" uses this too). */
  function selectSteer(workerId) {
    const b = steerableBees(S.st?.workers).find((x) => x.w.id === workerId);
    if (!b) { toast("That bee is no longer queued or buzzing", { error: true }); return false; }
    setSteer({ workerId, kind: b.kind, name: beeDisplayName(b.w, shortName), mode: b.kind === "queued" ? "append" : "followup" });
    close(); composer.focus();
    return true;
  }
  /** v1.2.6: pin a catalog model on this thread (PATCH directModel); a typed one-shot provider slash is dropped. */
  async function pickModel(m) {
    if (relay.steer) setSteer(null);
    await setDirectModel(directModelPick(m, thread()?.directModel || null));
    const lead = splitLead(composer.value);
    if (lead.prov) composer.value = joinLead({ ...lead, prov: null });
    close(); changed();
  }
  function modelPanel() {
    start("model", "Model & effort", true);
    const lead = splitLead(composer.value);
    const dm = thread()?.directModel || null;
    const catalog = S.st?.modelCatalog || [];
    if (relay.steer) button("✕ Stop steering " + relay.steer.name, () => { setSteer(null); modelPanel(); }, "back to chat");
    const queen = button(QUEEN_OPTION, async () => {
      if (relay.steer) setSteer(null);
      if (dm) await setDirectModel(null);
      if (lead.prov) composer.value = joinLead({ ...splitLead(composer.value), prov: null });
      changed(); modelPanel();
    }, !dm && !lead.prov && !relay.steer ? "✓" : "");
    queen.classList.add("mp-queen"); queen.setAttribute("aria-pressed", String(!dm && !lead.prov && !relay.steer));
    // A typed one-shot slash (/o, /a, ...) answers this ONE message; the pinned model / Queen takes over again after.
    if (lead.prov) {
      const one = button("One-shot " + lead.prov + " · this message only", () => setLead("prov", null), "× clear");
      one.classList.add("mp-oneshot");
    }
    for (const g of pickerGroups(catalog)) {
      const h = document.createElement("div"); h.className = "menu-sec mp-grp"; h.dataset.cli = g.cli;
      const badge = document.createElement("span"); badge.className = "cli-badge mp-badge";
      badge.innerHTML = cliBadgeHtml(g.icon, S.st?.settings?.appearance?.cliIcons || null, { size: 14 });
      const name = document.createElement("span"); name.className = "mp-cli"; name.textContent = g.label;
      h.append(badge, name); pop.append(h);
      for (const m of g.models) {
        const on = isPinnedModel(dm, m) && !lead.prov;
        const b = button(m.label, () => pickModel(m), on ? "✓" : "");
        b.classList.add("mp-model"); b.dataset.key = m.key; b.setAttribute("aria-pressed", String(on));
      }
    }
    const row = document.createElement("div"); row.className = "effort-row"; pop.append(row);
    // Effort: a pinned model's effort is saved on the thread; otherwise (Queen / one-shot slash) it is a lead prefix.
    const entry = dm && !lead.prov ? catalogEntry(catalog, dm) : null;
    for (const cmd of EFFORT_CMDS) {
      if (entry) {
        const e = EFFORT_BY_CMD[cmd];
        const b = button(efforts[cmd], async () => { await setDirectModel({ providerId: dm.providerId, model: dm.model || "", effort: e }); sync(); modelPanel(); }, dm.effort === e ? "✓" : "", row);
        if (!entry.efforts.includes(e)) { b.disabled = true; b.title = entry.efforts.length ? `${entry.label} supports ${entry.efforts.map((x) => EFFORT_LABELS[x]).join(" / ")}` : `${entry.label} has no effort setting`; }
      } else button(efforts[cmd], () => setLead("effort", cmd), lead.effort === cmd ? "✓" : "", row);
    }
    // v1.2.2 Draft-to-notes.md relay: only for a non-Queen model (one-shot slash or the pinned model; zero Queen tokens).
    if ((lead.prov || dm) && !relay.steer) {
      const d = button(DRAFT_LABEL, () => { relay.draft = !relay.draft; showFlags(); sync(); onRelayChange(); modelPanel(); }, relay.draft ? "✓" : "notes.md", pop);
      d.classList.add("relay-item"); d.setAttribute("aria-pressed", String(relay.draft));
      const help = document.createElement("span"); help.className = "mode-desc"; help.textContent = "This model structures your note and Hivemind appends it to <project>/notes.md — Queen Bee is not called."; d.append(help);
    }
    // v1.2.2 Direct Bee Steering: every Queued / Buzzing Now bee.
    const bees = steerableBees(S.st?.workers);
    if (bees.length) {
      const h = document.createElement("div"); h.className = "menu-sec"; h.textContent = "🐝 Steer a Bee"; pop.append(h);
      for (const { w, kind } of bees) {
        const name = beeDisplayName(w, shortName);
        button((kind === "queued" ? "⏳ " : "🐝 ") + name, () => selectSteer(w.id), relay.steer?.workerId === w.id ? "✓" : (kind === "queued" ? "Queued" : "Buzzing"));
      }
    }
  }
  function permissions() {
    start("permission", "Folder & Terminal · This Conversation", true);
    const global = S.st?.settings?.safety?.defaultPermissionMode || "turbo";
    for (const [id,[icon,,label,desc]] of Object.entries(modes)) {
      const selected = (thread()?.permissionMode || global) === id;
      const b = button(icon + " " + label, async () => { await setPermission(id); close(); sync(); }, id === global ? "From settings" : "");
      b.setAttribute("aria-pressed", selected);
      const help = document.createElement("span"); help.className = "mode-desc"; help.textContent = desc; b.append(help);
    }
    if (thread()?.permissionMode) button("Use settings default", async () => { await setPermission("inherit"); close(); sync(); });
    // v2.4.4 (BRW-04): browser site & download permissions live right inside the same chat-bar shield menu (separate from Turbo, never bypassing password/purchase).
    const bh = document.createElement("div"); bh.className = "menu-sec"; bh.textContent = "🌐 Browser (Sites & Downloads)"; pop.append(bh);
    const ba = S.st?.settings?.browserApprovals || {};
    const updateBa = async (patch) => {
      try {
        const next = await api("/api/agent-browser/permissions", patch);
        if (S.st?.settings && next) S.st.settings.browserApprovals = next;
        permissions();
      } catch (e) { toast(e?.message || "Could not update browser permissions", { error: true }); }
    };
    const mkBaToggle = (label, desc, key, on) => {
      const b = button(label, () => updateBa({ [key]: !on }), on ? "✓ On" : "Ask");
      b.setAttribute("aria-pressed", String(Boolean(on)));
      b.dataset.abMenuKey = key;
      const help = document.createElement("span"); help.className = "mode-desc"; help.textContent = desc; b.append(help);
    };
    mkBaToggle("🌐 Allow all sites", "Let bees open and browse any site without asking.", "allowAllOrigins", Boolean(ba.allowAllOrigins));
    mkBaToggle("⬇ Allow all downloads", "Let bees download files without asking.", "allowAllDownloads", Boolean(ba.allowAllDownloads));
    const savedCount = (ba.allowedOrigins?.length || 0) + (ba.allowedDownloadOrigins?.length || 0);
    if (ba.allowAllOrigins || ba.allowAllDownloads || savedCount > 0) {
      button("↺ Reset saved browser approvals", () => updateBa({ reset: true }), savedCount ? `${savedCount} saved` : "");
    }
    const note = document.createElement("div"); note.className = "mode-desc"; note.style.padding = "4px 10px 6px";
    note.textContent = "Passwords and checkout / payment actions always ask every time."; pop.append(note);
  }
  function showFlags() {
    const row = $("#modeRow"); row.replaceChildren();
    for (const [key,label] of Object.entries(research)) if (flags[key]) button(label + " ×", () => { flags[key] = false; showFlags(); }, "", row);
    if (relay.draft) button(DRAFT_LABEL + " ×", () => { relay.draft = false; showFlags(); sync(); onRelayChange(); }, "", row).classList.add("relay-chip");
    if (relay.steer) {
      const st = relay.steer;
      const chip = document.createElement("span"); chip.className = "steer-chip";
      const name = document.createElement("span"); name.textContent = (st.kind === "queued" ? "⏳ Steering " : "🐝 Steering ") + st.name; chip.append(name);
      if (st.kind === "queued") { const m = document.createElement("small"); m.textContent = STEER_LABELS.append; chip.append(m); }
      else {
        const seg = document.createElement("span"); seg.className = "steer-seg"; seg.setAttribute("role", "radiogroup"); seg.setAttribute("aria-label", "Steer mode");
        for (const mode of ["followup", "interrupt"]) {
          const b = document.createElement("button"); b.type = "button"; b.textContent = STEER_LABELS[mode];
          b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(st.mode === mode)); b.className = st.mode === mode ? "on" : "";
          b.dataset.tip = mode === "interrupt" ? "Stop its current process now and relaunch it with your note" : "Run your note right after its current step finishes";
          b.onclick = () => { relay.steer = { ...relay.steer, mode }; showFlags(); };
          seg.append(b);
        }
        chip.append(seg);
      }
      const x = document.createElement("button"); x.type = "button"; x.className = "steer-x"; x.textContent = "×"; x.setAttribute("aria-label", "Stop steering");
      x.onclick = () => setSteer(null); chip.append(x);
      row.append(chip);
    }
    row.hidden = !row.children.length;
  }
  function plugins() {
    start("plugins", "Plugins & MCP");
    for (const [kind,list] of [["skill", S.ext?.skills], ["mcp", S.ext?.mcpServers]]) {
      for (const entry of list || []) button(entry.name || entry.slug, async () => {
        applyExtensions(await api("/api/extensions/toggle", { kind, id: entry.id, enabled: !entry.enabled })); plugins();
      }, entry.enabled ? "On" : "Off");
    }
    button("Manage Extensions…", () => { close(); settings.open("extensions"); });
  }
  async function mentions(token) {
    start("mention", "Mention project file");
    const request = sequence, pid = project()?.id;
    const search = document.createElement("input"); search.type = "search"; search.placeholder = "Search project files"; search.setAttribute("aria-label", search.placeholder);
    search.value = token?.slice(1) || ""; pop.append(search);
    const list = document.createElement("div"); pop.append(list); search.focus();
    if (!pid) { list.textContent = "Select a project to browse files."; return; }
    list.textContent = "Loading files…";
    try {
      const { files } = await api("/api/project/files?projectId=" + encodeURIComponent(pid));
      if (sequence !== request || pid !== project()?.id) return;
      function filter() {
        list.replaceChildren();
        for (const file of files.filter(f => f.toLowerCase().includes(search.value.toLowerCase()))) button(file, () => {
          if (pid !== project()?.id) { close(); return; }
          if (token) composer.selectionStart = composer.selectionEnd - token.length;
          insert("@" + file);
        }, "", list);
        if (!list.children.length) list.textContent = "No matching files";
      }
      search.oninput = filter; filter();
      search.onkeydown = e => { if (e.key === "Enter") list.querySelector("button")?.click(); };
    } catch (e) { if (sequence === request) list.textContent = e.message; }
  }
  function triggerFilePick() {
    close();
    if (typeof pickFiles === "function") pickFiles();
    else $("#fileInput").click();
  }
  function actions() {
    start("actions", "Add Context & Actions");
    button("📎 Add files or photos", () => triggerFilePick(), "Ctrl+U");
    button("📁 Add folder context", () => {
      start("folder", "Add folder context");
      const input = document.createElement("input");
      input.setAttribute("aria-label", "Folder path"); input.placeholder = "Project folder or subfolder";
      input.value = project()?.path || ""; pop.append(input); input.focus();
      const add = button("Attach folder", () => {
        const folder = input.value.trim();
        if (!folder) { input.focus(); return; }
        const tag = "[context: " + folder + "]";
        attach({ name: tag, text: tag }); close(); composer.focus();
      });
      input.onkeydown = e => { if (e.key === "Enter") add.click(); };
    });
    button("@ Mention project file", () => mentions());
    button("/ Slash commands & Skills", () => { close(); openSlash(); });
    button("🔌 Plugins & MCP", plugins, "›");
    for (const [key,label] of Object.entries(research)) button(label, () => { flags[key] = !flags[key]; showFlags(); close(); }, flags[key] ? "✓" : "");
    button("🎨 Sketch", () => { close(); if (openSketch) openSketch(); else openSketchpad(attach); });
    const drive = S.ext?.mcpServers?.some(m => m.enabled && /gdrive|google[\s_/-]*drive|drive\.google/i.test([m.name,m.url,m.command,...(m.args || [])].join(" ")));
    button("☁ Google Drive", () => drive ? insert("[context: Search Google Drive for relevant files]") : (close(), settings.open("extensions")), drive ? "" : "Set up");
    const image = button("🖼 Create image", () => image.dataset.ready ? insert("Create an image of") : (close(), settings.open("voice")), "Set up");
    api("/api/voice/status?image=1").then(s => { if (s.imageKeyConfigured || s.hasOpenAiKey) { image.dataset.ready = "1"; image.querySelector("small").remove(); } }).catch(() => {});
  }
  for (const [id,name,fn] of [["#btnComposerAdd","actions",actions],["#btnModel","model",modelPanel],["#btnPermissions","permission",permissions]])
    $(id).onclick = () => panel === name ? close() : fn();
  composer.addEventListener("input", () => {
    sync();
    const token = /(?:^|\s)(@[^\s@]*)$/.exec(composer.value.slice(0, composer.selectionStart));
    if (token) mentions(token[1]);
  });
  document.addEventListener("pointerdown", e => {
    if (!pop.contains(e.target) && !e.target.closest("#btnComposerAdd,#btnModel,#btnPermissions")) close();
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && panel) { close(); composer.focus(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "u" && !$("#composerBox").closest("[hidden]")) {
      e.preventDefault(); triggerFilePick();
    }
  });
  sync();
  return {
    sync, flags, relay, selectSteer, clearSteer: () => setSteer(null),
    setDraft(on) { relay.draft = Boolean(on); showFlags(); sync(); onRelayChange(); },
    // Research flags reset after every send; the steer target / Draft mode stay until the user turns them off.
    reset() { flags.webSearch = flags.deepResearch = false; showFlags(); close(); sync(); },
  };
}

// ---- v2.4 Wave C1: `/batch` slash command + inline Batch Preview card (nothing dispatches until Run Batch)
/** Slash autocomplete row for `/batch` (a client-side command row next to the provider / effort shortcuts). */
export const BATCH_SLASH_ROW = Object.freeze({
  cmd: "/batch", kind: "command", available: true, aliases: Object.freeze([]),
  label: "Fan one task out to many targets — /batch <task using {{target}}> :: a, b, c (shows a preview first)",
});
/** True when the chat box text is a `/batch …` command. */
export const isBatchCommand = (text) => /^\s*\/batch(?:\s|$)/i.test(String(text ?? ""));

/**
 * The Batch Preview card: planned sub-tasks (target + filled-in task) with the provider each would get right now,
 * the integration step, and Run Batch / Cancel. `preview` is the POST /api/v2/batch/preview response.
 */
export function batchPreviewCardHtml(preview, esc, { error = "" } = {}) {
  const e = typeof esc === "function" ? esc : (v) => String(v ?? "");
  if (error) {
    return `<div class="batch-card" role="group" aria-label="Batch preview"><div class="bc-head"><b>/batch preview</b></div><div class="bc-err" role="alert">${e(error)}</div><div class="bc-acts"><button type="button" class="btn sm" data-batch-cancel>Close</button></div></div>`;
  }
  const items = Array.isArray(preview?.items) ? preview.items : [];
  const provs = Array.isArray(preview?.providers?.items) ? preview.providers.items : [];
  const prov = (p) => (p?.providerId ? `<span class="bc-prov" title="Predicted from your Model Controls order; the final pick happens at dispatch">→ ${e(p.label || p.providerId)}</span>` : p?.blocked ? `<span class="bc-prov" title="${e(p.blocked)}">no model free now</span>` : `<span class="bc-prov">auto-routed</span>`);
  const rows = items.map((it, i) => `<li class="bc-item"><span class="bc-target">${e(it?.target)}</span><span class="bc-task">${e(String(it?.task || "").slice(0, 300))}</span>${prov(provs[i])}</li>`).join("");
  const integ = preview?.integrationStep;
  return `<div class="batch-card" role="group" aria-label="Batch preview">
    <div class="bc-head"><b>/batch preview</b><span>${e(items.length)} sub-task${items.length === 1 ? "" : "s"}, each in its own isolated worktree</span></div>
    <div class="bc-sub">Merged on <code>${e(preview?.integrationBranch || "")}</code> and verified together before anything touches ${e(integ?.baseBranch || "your base branch")}${preview?.providers?.integration ? ` (integration ${prov(preview.providers.integration)})` : ""}.</div>
    <ul class="bc-list">${rows}</ul>
    <div class="bc-acts"><button type="button" class="btn sm" data-batch-cancel>Cancel</button><button type="button" class="btn sm go" data-batch-run>Run Batch</button></div>
  </div>`;
}
