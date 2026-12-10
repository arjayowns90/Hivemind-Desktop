import { splitLead, joinLead, PROVIDER_PILLS, EFFORT_CMDS } from "./commands_strip.js";
import { openSketchpad } from "./sketchpad.js";

const modes = {
  review: ["🔒", "Review", "Request Review", "Approve every worker dispatch & edit plan before anything runs."],
  turbo: ["🛡", "Turbo", "Turbo", "Run worker dispatches and edits automatically without pausing."],
  readonly: ["👁", "Read-Only", "Read-Only", "Answers and analysis only — blocks all edits and mutating worker runs in this conversation."]
};
const research = { webSearch: "🌐 Web search", deepResearch: "🔬 Deep research" };
const efforts = { "/low": "Low", "/med": "Med", "/high": "High", "/extra": "Extra" };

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

export function createComposerMenu({ $, api, S, settings, project, thread, setPermission, attach, applyExtensions, openSlash, toast }) {
  const pop = $("#composerMenu"), composer = $("#composer");
  const flags = { webSearch: false, deepResearch: false };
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
    const label = [model || "Queen", efforts[lead.effort] || (model ? (command?.provider === "fable" ? "High" : "Med") : "")].filter(Boolean).join(" · ");
    pill("#btnModel", model ? "◈" : "👑", label);
    const mode = modes[thread()?.permissionMode || S.st?.settings?.safety?.defaultPermissionMode] || modes.turbo;
    pill("#btnPermissions", mode[0], mode[1]);
  }
  function setLead(key, value) {
    composer.value = joinLead({ ...splitLead(composer.value), [key]: value });
    changed(); modelPanel();
  }
  function modelPanel() {
    start("model", "Model & effort", true);
    const lead = splitLead(composer.value);
    button("👑 Queen Bee (Auto)", () => setLead("prov", null), !lead.prov ? "✓" : "");
    for (const [cmd,label] of [...PROVIDER_PILLS, ["/d", "Aider"], ["/oc", "OpenCode"]]) {
      if (S.st?.slashCommands?.some(r => r.cmd === cmd && (r.installed || r.available)))
        button(label, () => setLead("prov", cmd), lead.prov === cmd ? "✓" : cmd);
    }
    const row = document.createElement("div"); row.className = "effort-row"; pop.append(row);
    for (const cmd of EFFORT_CMDS) button(efforts[cmd], () => setLead("effort", cmd), lead.effort === cmd ? "✓" : "", row);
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
  return { sync, flags, reset() { flags.webSearch = flags.deepResearch = false; showFlags(); close(); sync(); } };
}
