import { splitLead, joinLead, PROVIDER_PILLS, EFFORT_CMDS } from "./commands_strip.js";
import { openSketchpad } from "./sketchpad.js";
import { beeSections } from "./bees_panel.js";

const modes = {
  review: ["🔒", "Review", "Request Review", "Approve every worker dispatch & edit plan before anything runs."],
  turbo: ["🛡", "Turbo", "Turbo", "Run worker dispatches and edits automatically without pausing."],
  readonly: ["👁", "Read-Only", "Read-Only", "Answers and analysis only — blocks all edits and mutating worker runs in this conversation."]
};
const research = { webSearch: "🌐 Web search", deepResearch: "🔬 Deep research" };
const efforts = { "/low": "Low", "/med": "Med", "/high": "High", "/extra": "Extra" };

/** v1.2.2 Direct Bee Steering modes per bee section. */
export const STEER_LABELS = Object.freeze({ append: "Append to brief", followup: "Queue follow-up", interrupt: "Interrupt & steer" });
export const DRAFT_LABEL = "📝 Draft to notes.md";

/** Short display name for a bee in the steer dropdown / pill. */
export function beeDisplayName(w, shortName = (p) => p) {
  if (!w) return "";
  if (w.name) return String(w.name);
  const base = (w.providerId && shortName(w.providerId)) || "Bee";
  return `${base} ${String(w.id || "").slice(-4)}`.trim();
}

/** Steerable bees: [{ w, kind: "queued" | "buzzing" }] (queued first, in queue order). */
export function steerableBees(workers) {
  const { queued, buzzing } = beeSections(workers || []);
  return [...queued.map((w) => ({ w, kind: "queued" })), ...buzzing.map((w) => ({ w, kind: "buzzing" }))];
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
export function steerRequest(steer, text) {
  const mode = steer.kind === "queued" ? "append" : (steer.mode === "interrupt" ? "interrupt" : "followup");
  return { path: `/api/workers/${encodeURIComponent(steer.workerId)}/steer`, body: { mode, text } };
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

export function createComposerMenu({ $, api, S, settings, project, thread, setPermission, attach, applyExtensions, openSlash, toast, shortName = (p) => p, onRelayChange = () => {} }) {
  const pop = $("#composerMenu"), composer = $("#composer");
  const flags = { webSearch: false, deepResearch: false };
  // v1.2.2 relay state: Draft-to-notes.md (non-Queen model only) and the bee being steered (null = normal chat).
  const relay = { draft: false, steer: null };
  let panel = "", sequence = 0;
  const close = () => { panel = ""; sequence++; pop.hidden = true; };
  function start(name, title, right = false) {
    sequence++; panel = name; pop.replaceChildren(); pop.hidden = false;
    $("#slashPop").hidden = true;
    pop.classList.toggle("right", right);
    const h = document.createElement("strong"); h.textContent = title; pop.append(h);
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
    const b = $(id); b.textContent = icon;
    const span = document.createElement("span"); span.textContent = " " + label; b.append(span, " ▾");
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
    if (relay.draft && !model) { relay.draft = false; showFlags(); onRelayChange(); }
    const [icon, label] = modelPillLabel({ steer: relay.steer, model, draft: relay.draft, effortLabel: efforts[lead.effort] || (model ? (command?.provider === "fable" ? "High" : "Med") : "") });
    pill("#btnModel", icon, label);
    $("#btnModel").classList.toggle("steering", Boolean(relay.steer));
    $("#btnModel").classList.toggle("drafting", relay.draft);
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
  function modelPanel() {
    start("model", "Model & effort", true);
    const lead = splitLead(composer.value);
    if (relay.steer) button("✕ Stop steering " + relay.steer.name, () => { setSteer(null); modelPanel(); }, "back to chat");
    button("👑 Queen Bee (Auto)", () => { if (relay.steer) setSteer(null); setLead("prov", null); }, !lead.prov && !relay.steer ? "✓" : "");
    for (const [cmd,label] of [...PROVIDER_PILLS, ["/d", "Aider"], ["/oc", "OpenCode"]]) {
      if (S.st?.slashCommands?.some(r => r.cmd === cmd && (r.installed || r.available)))
        button(label, () => setLead("prov", cmd), lead.prov === cmd ? "✓" : cmd);
    }
    const row = document.createElement("div"); row.className = "effort-row"; pop.append(row);
    for (const cmd of EFFORT_CMDS) button(efforts[cmd], () => setLead("effort", cmd), lead.effort === cmd ? "✓" : "", row);
    // v1.2.2 Draft-to-notes.md relay: only for a non-Queen worker model (zero Queen tokens).
    if (lead.prov && !relay.steer) {
      const d = button(DRAFT_LABEL, () => { relay.draft = !relay.draft; showFlags(); sync(); onRelayChange(); modelPanel(); }, relay.draft ? "✓" : "notes.md", pop);
      d.classList.add("relay-item"); d.setAttribute("aria-pressed", String(relay.draft));
      const help = document.createElement("span"); help.className = "mode-desc"; help.textContent = "This worker structures your note and Hivemind appends it to <project>/notes.md — Queen Bee is not called."; d.append(help);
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
    start("permission", "This Conversation", true);
    const global = S.st?.settings?.safety?.defaultPermissionMode || "turbo";
    for (const [id,[icon,,label,desc]] of Object.entries(modes)) {
      const selected = (thread()?.permissionMode || global) === id;
      const b = button(icon + " " + label, async () => { await setPermission(id); close(); sync(); }, id === global ? "From settings" : "");
      b.setAttribute("aria-pressed", selected);
      const help = document.createElement("span"); help.className = "mode-desc"; help.textContent = desc; b.append(help);
    }
    if (thread()?.permissionMode) button("Use settings default", async () => { await setPermission("inherit"); close(); sync(); });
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
  function actions() {
    start("actions", "Add Context & Actions");
    button("📎 Add files or photos", () => { close(); $("#fileInput").click(); }, "Ctrl+U");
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
    button("🎨 Sketch", () => { close(); openSketchpad(attach); });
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
      e.preventDefault(); close(); $("#fileInput").click();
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
