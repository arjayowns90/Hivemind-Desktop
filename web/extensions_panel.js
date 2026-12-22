// v1.2 Extensions: Skills & Rules, MCP Servers, UI Plugins & Themes, Cross-CLI Bridges (Settings › Extensions).
// Secret values never reach the browser: the server masks every MCP env / header value as "••••".
// v2.5.0 Wave 3: renderExtensions() mounts the unified Plugins & Skills storefront (web/plugins_store.js); these
// sections live on inside its Installed tab as collapsible, still-mounted <details> (renderExtensionSections, embedded).
import { esc } from "./api.js";
import { mountPluginsStore, sectionVisible, providerMatches } from "./plugins_store.js";

export const MASK = "••••";
export const BRIDGE_TARGETS = Object.freeze([["antigravity", "Antigravity"], ["claude", "Claude Code"], ["codex", "Codex"], ["qwen", "Qwen"], ["copilot", "Copilot"]]);
export const SOURCE_BADGE = Object.freeze({
  antigravity: "Antigravity", "antigravity-plugin": "AG plugin", "claude-code": "Claude Code", project: "Project", "hmd-plugin": "HMD plugin",
  codex: "Codex", hmd: "Custom", qwen: "Qwen", copilot: "Copilot",
});

/** Case-insensitive search over name / slug / description / source. */
export function filterSkills(list, q) {
  const s = String(q || "").trim().toLowerCase();
  if (!s) return [...(list || [])];
  return (list || []).filter((x) => [x.name, x.slug, x.description, x.source, x.path].some((v) => String(v || "").toLowerCase().includes(s)));
}

/** "KEY=VALUE" lines -> object (blank / comment lines skipped). Throws on a malformed line. */
export function parseEnvLines(text) {
  const out = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) throw new Error(`env line must be KEY=VALUE: ${line.slice(0, 40)}`);
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * Keep one <link rel="stylesheet" data-hmd-plugin="<id>"> per ENABLED plugin with a stylesheet; remove every other
 * plugin link immediately (disabled / uninstalled). hrefFor(id) builds the token-protected URL. Returns the live ids.
 */
export function syncPluginStyles(doc, plugins, hrefFor) {
  const want = new Map((plugins || []).filter((p) => p && p.enabled && p.hasCss).map((p) => [p.id, hrefFor(p.id, p.version)]));
  for (const link of [...doc.querySelectorAll("link[data-hmd-plugin]")]) {
    const id = link.getAttribute("data-hmd-plugin");
    if (!want.has(id) || link.getAttribute("href") !== want.get(id)) link.remove();
  }
  for (const [id, href] of want) {
    if (doc.querySelector(`link[data-hmd-plugin="${id}"]`)) continue; // ids are [a-z0-9_-] only (validated server-side)
    const l = doc.createElement("link");
    l.setAttribute("rel", "stylesheet"); l.setAttribute("data-hmd-plugin", id); l.setAttribute("href", href);
    doc.head.appendChild(l);
  }
  return [...want.keys()];
}

const badge = (src) => `<span class="ext-badge" data-src="${esc(src)}">${esc(SOURCE_BADGE[src] || src)}</span>`;

/**
 * Render the Extensions section into `c`. deps: { api(path, body?), apiDelete(path), toast(text, opts), onChanged(snapshot) }
 * v2.5.0: mounts the unified Plugins & Skills storefront; every section below stays inside its Installed tab.
 */
export function renderExtensions(c, { api, apiDelete, toast, onChanged = () => {} }) {
  return mountPluginsStore(c, { api, apiDelete, toast, onChanged, renderSections: renderExtensionSections, parseEnvLines });
}

/**
 * The Skills / Rules / MCP / UI Plugins & Themes / Cross-CLI Bridge sections. `embedded` (the storefront's Installed
 * tab) renders each as its own collapsible <details class="plg-sec"> driven by the store's search / Type / Provider
 * filter (setFilter); standalone keeps the original two-column layout. -> { reload, setFilter, snapshot }
 */
export function renderExtensionSections(c, { api, apiDelete, toast, onChanged = () => {} }, { embedded = false, filter = null } = {}) {
  let snap = null; let q = ""; let busy = false;
  const ui = { targets: new Set(["claude", "codex"]), includeSkills: true, includeRules: true, includeMcp: true, plan: null, applied: null, mcpFormOpen: false };
  let filt = { type: "all", provider: "all", q: "", ...(filter || {}) };
  const closed = new Set();

  const load = async () => {
    try { snap = await api("/api/extensions"); onChanged(snap); } catch (e) { c.innerHTML = `<div class="set-sec"><h3>Extensions</h3><p class="desc">${esc(e.message)}</p></div>`; return; }
    draw();
  };
  const act = async (fn, okText) => {
    if (busy) return; busy = true;
    try { const r = await fn(); if (r && r.skills) { snap = { ...snap, ...r }; onChanged(snap); } if (okText) toast(okText); } catch (e) { toast(e.message, { error: true }); }
    busy = false; draw();
  };
  const toggle = (kind, id, enabled) => act(() => api("/api/extensions/toggle", { kind, id, enabled }));

  function skillsHtml() {
    const skills = filterSkills(snap.skills, q);
    const rules = filterSkills(snap.rules, q);
    return `<div class="set-sec ext-sec" data-ext="skills"><h3>Skills &amp; Rules</h3>
      <p class="desc">Auto-discovered <code>SKILL.md</code> skills and rule files. Enabled ones are summarised for Queen Bee and every worker; type <b>/&lt;skill-name&gt;</b> in the chat to load a skill's full instructions.</p>
      <input type="search" class="ext-search" data-ext-q placeholder="Search skills &amp; rules…" value="${esc(q)}">
      <div class="ext-pills">${skills.map((s) => `<button class="ext-pill${s.enabled ? " on" : ""}" data-kind="skill" data-id="${esc(s.id)}" data-tip="${esc(`${s.description || s.name} — ${s.path}`)}"><span class="ext-dot"></span>/${esc(s.slug)}${badge(s.source)}</button>`).join("") || `<span class="muted">No skills found.</span>`}</div>
      <div class="ext-pills rules">${rules.map((r) => `<button class="ext-pill${r.enabled ? " on" : ""}" data-kind="rule" data-id="${esc(r.id)}" data-tip="${esc(r.path)}"><span class="ext-dot"></span>${esc(r.name)}${badge(r.scope === "user" ? "claude-code" : "project")}</button>`).join("") || `<span class="muted">No rule files (CLAUDE.md / AGENTS.md) found.</span>`}</div></div>`;
  }

  function mcpHtml(list = snap.mcpServers) {
    const rows = (list || []).map((m) => {
      const target = m.url ? esc(m.url) : `${esc(m.command || "")} ${esc((m.args || []).join(" "))}`;
      const env = (m.envKeys || []).length ? `<small class="ext-env">env: ${m.envKeys.map((k) => `${esc(k)}=${MASK}`).join(" · ")}</small>` : "";
      return `<div class="ext-row"><div class="ext-main"><b>${esc(m.name)}</b>${badge(m.source)}<code class="ext-cmd">${target}</code>${env}</div>
        ${m.editable ? `<button class="btn sm" data-mcp-del="${esc(m.name)}">Delete</button>` : ""}
        <input type="checkbox" class="sw" data-kind="mcp" data-id="${esc(m.id)}" ${m.enabled ? "checked" : ""} aria-label="Enable ${esc(m.name)}"></div>`;
    }).join("");
    return `<div class="set-sec ext-sec" data-ext="mcp"><h3>MCP Servers</h3>
      <p class="desc">Read from Antigravity, Claude Code, Codex and your custom list. Secret values are always shown as <code>${MASK}</code>.</p>
      <div class="ext-list">${rows || `<span class="muted">No MCP servers configured.</span>`}</div>
      <details class="ext-add" data-mcp-add ${ui.mcpFormOpen ? "open" : ""}><summary>+ Add custom MCP server</summary>
      <form class="ext-form" data-mcp-form>
        <div class="grid2"><label class="field">Name<input type="text" name="name" maxlength="64" placeholder="my-server" required></label>
        <label class="field">Command (stdio)<input type="text" name="command" placeholder="npx"></label>
        <label class="field">Args (one per line)<textarea name="args" rows="2" placeholder="-y&#10;some-mcp-package"></textarea></label>
        <label class="field">…or URL (http)<input type="text" name="url" placeholder="http://127.0.0.1:8080/mcp"></label></div>
        <label class="field">Env (KEY=VALUE per line, stored locally)<textarea name="env" rows="2" placeholder="LOG_LEVEL=info"></textarea></label>
        <div class="ext-actions"><button class="btn primary sm">Save MCP server</button></div></form></details></div>`;
  }

  function pluginsHtml(list = snap.plugins) {
    const rows = (list || []).map((p) => `<div class="ext-row"><div class="ext-main"><b>${esc(p.name)}</b><small>v${esc(p.version)}${p.author ? ` · ${esc(p.author)}` : ""}${p.hasCss ? " · theme" : ""}${p.skills ? ` · ${p.skills} skill(s)` : ""}</small><small class="muted">${esc(p.description || "")}</small></div>
      <button class="btn sm" data-plugin-del="${esc(p.id)}">Uninstall</button><input type="checkbox" class="sw" data-kind="plugin" data-id="${esc(p.id)}" ${p.enabled ? "checked" : ""} aria-label="Enable ${esc(p.name)}"></div>`).join("");
    return `<div class="set-sec ext-sec" data-ext="plugins"><h3>UI Plugins &amp; Themes</h3>
      <p class="desc">Folders with a <code>hivemind-plugin.json</code> manifest (optional stylesheet, layout preset and skills).</p>
      <div class="ext-list">${rows || `<span class="muted">No plugins installed.</span>`}</div>
      <div class="ext-install"><input type="text" data-plugin-path placeholder="Plugin folder path"><button class="btn sm" data-install="local">Install from Folder</button></div>
      <div class="ext-install"><input type="text" data-plugin-url placeholder="https://github.com/your-org/your-plugin"><button class="btn sm" data-install="github">Install from GitHub</button></div></div>`;
  }

  function bridgesHtml() {
    const plan = ui.applied || ui.plan;
    const rows = (plan?.actions || []).map((a) => `<li class="ext-act" data-action="${esc(a.action)}"><span class="ext-act-tag">${esc(a.done ? "done" : a.action)}</span><b>${esc(a.target)}</b> · ${esc(a.kind)} <code>${esc(a.name || "")}</code><small>${esc(a.reason || "")}${a.path ? ` — ${esc(a.path)}` : ""}</small></li>`).join("");
    return `<div class="set-sec ext-sec" data-ext="bridges"><h3>Cross-CLI Bridges</h3>
      <p class="desc">Share enabled skills, project rules (AGENTS.md ⇄ CLAUDE.md) and non-secret MCP definitions with other CLIs. Preview first; Apply never overwrites, never copies secrets, and backs up every config it edits (<code>.bak</code>).</p>
      <div class="ext-targets">${BRIDGE_TARGETS.map(([id, label]) => `<label class="chk"><input type="checkbox" data-target="${id}" ${ui.targets.has(id) ? "checked" : ""}> ${label}</label>`).join("")}</div>
      <div class="ext-targets">${[["includeSkills", "Skills"], ["includeRules", "Rules"], ["includeMcp", "MCP servers"]].map(([k, l]) => `<label class="chk"><input type="checkbox" data-inc="${k}" ${ui[k] ? "checked" : ""}> ${l}</label>`).join("")}</div>
      <div class="ext-actions"><button class="btn sm" data-bridge="preview">Preview</button><button class="btn primary sm" data-bridge="apply" ${ui.plan ? "" : "disabled"}>Apply Bridge</button>
        ${plan ? `<span class="muted">${ui.applied ? "Applied" : "Dry run"}: ${plan.summary?.create || 0} create · ${plan.summary?.update || 0} update · ${plan.summary?.skip || 0} skip${ui.applied?.backups?.length ? ` · ${ui.applied.backups.length} backup(s)` : ""}</span>` : ""}</div>
      ${rows ? `<ul class="ext-acts">${rows}</ul>` : ""}</div>`;
  }

  // ---- v2.5.0 embedded (storefront Installed tab): one collapsible section per kind, filtered by the store
  const sec = (id, title, count, inner) => `<details class="plg-sec ext-sec" data-plg-sec="${id}" data-ext="${id}"${closed.has(id) ? "" : " open"}${sectionVisible(id, filt) ? "" : " hidden"}><summary class="plg-sec-h"><span>${title}</span><span class="plg-count">${count}</span></summary><div class="plg-sec-b">${inner}</div></details>`;
  const nameQ = (x) => !filt.q || [x.name, x.slug, x.description, x.url, x.command].some((v) => String(v || "").toLowerCase().includes(filt.q.toLowerCase()));
  function embeddedHtml() {
    const skills = filterSkills(snap.skills, filt.q).filter((s) => providerMatches(s.source, filt.provider));
    const rules = filterSkills(snap.rules, filt.q);
    const skillRows = skills.map((s) => `<div class="ext-row plg-row"><div class="ext-main"><button type="button" class="plg-link plg-skill-name" data-plg-skill="${esc(s.id)}">/${esc(s.slug)}</button>${badge(s.source)}<small class="muted plg-row-d" data-tip="${esc(s.path)}">${esc(s.description || s.name)}</small></div>
      <button type="button" class="btn sm" data-plg-share-skill="${esc(s.id)}" data-tip="Share this SKILL.md with Claude, Antigravity and Codex (never overwrites)">Share</button><input type="checkbox" class="sw" data-kind="skill" data-id="${esc(s.id)}" ${s.enabled ? "checked" : ""} aria-label="Enable ${esc(s.slug)}"></div>`).join("");
    const rulePills = rules.map((r) => `<button class="ext-pill${r.enabled ? " on" : ""}" data-kind="rule" data-id="${esc(r.id)}" data-tip="${esc(r.path)}"><span class="ext-dot"></span>${esc(r.name)}${badge(r.scope === "user" ? "claude-code" : "project")}</button>`).join("");
    const mcpAll = snap.mcpServers || [];
    const mcp = mcpAll.filter((m) => nameQ(m) && providerMatches(m.source, filt.provider));
    const plugins = (snap.plugins || []).filter(nameQ);
    return sec("skills", "Skills", skills.length, `<p class="desc">Auto-discovered <code>SKILL.md</code> skills (Claude Code, Antigravity, Codex <code>~/.codex/skills</code>, project <code>.agents/skills</code>, Hivemind). Type <b>/&lt;skill-name&gt;</b> in the chat to load one; <b>Share</b> copies a portable skill to the other CLIs.</p><div class="ext-list">${skillRows || `<span class="muted">No skills found.</span>`}</div>`)
      + sec("mcp", "MCP Servers", mcp.length, mcpHtml(mcp).replace(/^<div class="set-sec ext-sec" data-ext="mcp"><h3>MCP Servers<\/h3>/, "<div>"))
      + sec("rules", "Rules", rules.length, `<p class="desc">Rule files (AGENTS.md / CLAUDE.md) summarised for Queen Bee and every worker.</p><div class="ext-pills rules">${rulePills || `<span class="muted">No rule files (CLAUDE.md / AGENTS.md) found.</span>`}</div>`)
      + sec("themes", "HMD UI Plugins &amp; Themes", plugins.length, pluginsHtml(plugins).replace(/^<div class="set-sec ext-sec" data-ext="plugins"><h3>UI Plugins &amp; Themes<\/h3>/, "<div>"))
      + sec("bridge", "Cross-CLI Bridge", "", bridgesHtml().replace(/^<div class="set-sec ext-sec" data-ext="bridges"><h3>Cross-CLI Bridges<\/h3>/, "<div>"));
  }

  function draw() {
    if (!snap) { c.innerHTML = `<div class="set-sec"><h3>Extensions</h3><p class="desc">Loading…</p></div>`; return; }
    if (embedded) {
      c.innerHTML = embeddedHtml();
      c.querySelectorAll("details.plg-sec[data-plg-sec]").forEach((d) => (d.ontoggle = () => { if (d.open) closed.delete(d.dataset.plgSec); else closed.add(d.dataset.plgSec); }));
    } else {
      // Two columns when the settings body is wide (CSS container query): Skills + MCP | Plugins + Bridges.
      c.innerHTML = `<div class="ext-grid"><div class="ext-col">${skillsHtml()}${mcpHtml()}</div><div class="ext-col">${pluginsHtml()}${bridgesHtml()}</div></div>`;
    }
    const focused = document.activeElement?.matches?.("[data-ext-q]");
    c.querySelector("[data-mcp-add]").ontoggle = (e) => { ui.mcpFormOpen = e.target.open; };
    const search = c.querySelector("[data-ext-q]");
    if (search) search.oninput = () => { q = search.value; const pos = search.selectionStart; draw(); const s2 = c.querySelector("[data-ext-q]"); s2.focus(); s2.setSelectionRange(pos, pos); };
    if (focused && search) search.focus();
    c.querySelectorAll(".ext-pill[data-kind]").forEach((b) => (b.onclick = () => toggle(b.dataset.kind, b.dataset.id, !b.classList.contains("on"))));
    c.querySelectorAll("input.sw[data-kind]").forEach((i) => (i.onchange = () => toggle(i.dataset.kind, i.dataset.id, i.checked)));
    c.querySelectorAll("[data-mcp-del]").forEach((b) => (b.onclick = () => act(async () => { const r = await api("/api/extensions/mcp", { action: "delete", name: b.dataset.mcpDel }); snap.mcpServers = r.mcpServers; }, "MCP server removed")));
    const f = c.querySelector("[data-mcp-form]");
    f.onsubmit = (e) => {
      e.preventDefault();
      act(async () => {
        const args = f.args.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
        const body = { action: "upsert", name: f.name.value.trim(), env: parseEnvLines(f.env.value) };
        if (f.url.value.trim()) body.url = f.url.value.trim(); else { body.command = f.command.value.trim(); body.args = args; }
        const r = await api("/api/extensions/mcp", body); snap.mcpServers = r.mcpServers;
      }, "MCP server saved");
    };
    c.querySelectorAll("[data-plugin-del]").forEach((b) => (b.onclick = () => act(() => apiDelete(`/api/extensions/plugins/${encodeURIComponent(b.dataset.pluginDel)}`), "Plugin uninstalled")));
    c.querySelectorAll("[data-install]").forEach((b) => (b.onclick = () => act(() => (b.dataset.install === "local"
      ? api("/api/extensions/plugins/install", { source: "local", path: c.querySelector("[data-plugin-path]").value.trim() })
      : api("/api/extensions/plugins/install", { source: "github", url: c.querySelector("[data-plugin-url]").value.trim() })), "Plugin installed & enabled")));
    c.querySelectorAll("[data-target]").forEach((i) => (i.onchange = () => { if (i.checked) ui.targets.add(i.dataset.target); else ui.targets.delete(i.dataset.target); ui.plan = null; ui.applied = null; draw(); }));
    c.querySelectorAll("[data-inc]").forEach((i) => (i.onchange = () => { ui[i.dataset.inc] = i.checked; ui.plan = null; ui.applied = null; draw(); }));
    c.querySelectorAll("[data-bridge]").forEach((b) => (b.onclick = () => act(async () => {
      const body = { targets: [...ui.targets], includeSkills: ui.includeSkills, includeRules: ui.includeRules, includeMcp: ui.includeMcp };
      if (b.dataset.bridge === "preview") { ui.plan = await api("/api/extensions/bridge/preview", body); ui.applied = null; return; }
      ui.applied = await api("/api/extensions/bridge/apply", body); ui.plan = null;
      snap = { ...snap, ...(await api("/api/extensions")) }; onChanged(snap);
    }, b.dataset.bridge === "apply" ? "Bridge applied" : null)));
  }

  draw();
  load();
  return {
    reload: load,
    setFilter: (f) => { filt = { ...filt, ...(f || {}) }; if (embedded) draw(); },
    snapshot: () => snap,
  };
}
