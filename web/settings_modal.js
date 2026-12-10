// Settings modal (2-column snap layout): UI style switch + palettes, Account Safety Guards, Hardware & Anti-Lockup
// Guards, Voice agent (mode, model, push-to-talk, encrypted BYO keys), CLI paths & local models, Review Council.
// Style / palette apply live; API keys save immediately to the encrypted key store; everything else saves on "Save".
import { api, apiDelete, esc, longName, providerColor, toast } from "./api.js";
import { SEASONS, SEASON_ICON, SEASON_LABEL } from "./seasons.js";
import { PATTERN_LABELS, FONT_LABELS, DENSITY_LABELS, PROVIDER_COLOR_KEYS, DEFAULT_PROVIDER_COLORS, DEFAULT_APPEARANCE } from "./customizer.js";
import { renderExtensions } from "./extensions_panel.js";
import { ASPECT_BUCKETS, ASPECT_LABELS, profileNames, isBuiltinProfile, PANEL_IDS, PANEL_TITLES, listPanels, activeTree } from "./flex_tree.js";

const PALETTES = [
  ["obsidian", "Obsidian", "#f5b942"], ["amber", "Amber", "#f59e0b"], ["emerald", "Emerald", "#34d399"], ["sakura", "Sakura", "#fb7185"],
  ["amethyst", "Amethyst", "#c084fc"], ["cyan", "Cyan", "#38bdf8"], ["light", "Light", "#c98b1e"],
];
const SECTIONS = [["appearance", "Appearance & Customizer"], ["layout", "Layout Profiles & Docking"], ["safety", "Account Safety Guards"], ["hardware", "Hardware & Anti-Lockup"], ["voice", "Voice"], ["clis", "CLI Paths & Local Models"], ["council", "Review Council"], ["extensions", "Extensions"], ["about", "Profile, Data & Sync"]];
const PTT_KEYS = [["Space", "Space"], ["F8", "F8"], ["F9", "F9"], ["ControlRight", "Right Ctrl"], ["AltRight", "Right Alt"], ["Backquote", "` (backquote)"]];
const CLIS = ["claude", "codex", "agy", "qwen", "copilot", "gemini", "aider", "opencode"];

const PROVIDER_COLOR_NAMES = { gclaude: "Google Claude", claude: "Claude", fable: "Fable", codex: "Codex", gemini: "Gemini", qwen: "Qwen", local: "Local models" };
const BUCKET_HINT = { portrait_9_16: "ratio < 0.85", narrow_dock: "width < 720 px", standard_16_9: "0.85 – 1.95", ultrawide_21_9: "1.95 – 2.75", superwide_32_9: "≥ 2.75" };

export function createSettings({ getState, getProviders, applyStyle, onSaved, onStylePicked, customizer, layout: L, onExtensions = () => {} }) {
  const back = document.getElementById("modalBack");
  let section = "appearance";
  let draft = null;

  function open(sec = "appearance") {
    section = sec;
    const st = getState();
    const s = st.settings || {};
    draft = {
      style: s.style || "minimal", palette: s.palette || "obsidian",
      safety: { ...(s.safety || {}) }, localModel: s.localModel || "", cliOverrides: { ...(s.cliOverrides || {}) },
      council: { seats: [...(s.council?.seats || [])], quick: [...(s.council?.quick || [])] },
      voice: { mode: "realtime", realtimeModel: "gpt-realtime-mini", pushToTalk: true, pushToTalkKey: "Space", autoMuteSec: 20, ...(s.voice || {}) }, displayName: s.displayName || "",
    };
    back.innerHTML = `<div class="modal" role="dialog" aria-label="Settings">
      <nav class="set-nav"><h2>Settings</h2>${SECTIONS.map(([id, t]) => `<button data-sec="${id}">${t}</button>`).join("")}</nav>
      <div class="set-body"><button class="set-close" aria-label="Close">×</button>${SECTIONS.map(([id]) => `<div data-content="${id}"></div>`).join("")}
        <div class="set-actions"><span class="set-msg" data-msg></span><button class="btn" data-cancel>Close</button><button class="btn primary" data-save>Save changes</button></div></div></div>`;
    back.hidden = false;
    back.querySelector(".set-close").onclick = close;
    back.querySelector("[data-cancel]").onclick = close;
    back.querySelector("[data-save]").onclick = save;
    back.onmousedown = (e) => { if (e.target === back) close(); };
    for (const [id] of SECTIONS) { section = id; render(); }
    const body = back.querySelector(".set-body");
    const mark = (id) => back.querySelectorAll("[data-sec]").forEach((b) => b.classList.toggle("on", b.dataset.sec === id));
    back.querySelectorAll("[data-sec]").forEach((b) => (b.onclick = () => { const el = back.querySelector(`[data-content="${b.dataset.sec}"]`); body.scrollTo({ top: el.offsetTop - 14, behavior: "smooth" }); mark(b.dataset.sec); }));
    body.addEventListener("scroll", () => {
      let cur = SECTIONS[0][0];
      for (const [id] of SECTIONS) if (back.querySelector(`[data-content="${id}"]`).offsetTop - 40 <= body.scrollTop) cur = id;
      mark(cur);
    });
    mark(sec);
    if (sec !== SECTIONS[0][0]) { const el = back.querySelector(`[data-content="${sec}"]`); body.scrollTop = el.offsetTop - 14; }
  }

  function close() { back.hidden = true; back.innerHTML = ""; const st = getState().settings || {}; applyStyle(st.style || "minimal", st.palette || "obsidian"); }

  const num = (k, label, min, max, hint) => `<label class="field">${label}<input type="number" data-safety="${k}" min="${min}" max="${max}" step="1" value="${esc(draft.safety[k])}"><small>${hint}</small></label>`;
  const rerender = (id) => { const prev = section; section = id; if (back.querySelector(`[data-content="${id}"]`)) render(); section = prev; };
  const tog = (attr, checked, label, hint) => `<label class="toggle"><span>${label}<small>${hint}</small></span><input type="checkbox" class="sw" ${attr} ${checked ? "checked" : ""}></label>`;

  function render() {
    const c = back.querySelector(`[data-content="${section}"]`);
    const provs = getProviders();
    if (section === "appearance") {
      c.innerHTML = `<div class="set-sec"><h3>UI Style</h3><p class="desc">Switch instantly — the layout transforms live and the choice is remembered.</p>
        <div class="style-cards">
          <button class="style-card" data-style="minimal"><div class="sc-prev min"><i></i><i></i><i></i></div><b>Minimalist Gen 1 (Default)</b><small>Frameless 3-column layout: sidebar, Queen Bee chat, classic dashboard.</small></button>
          <button class="style-card" data-style="command"><div class="sc-prev cmd"><i></i><i></i><i></i></div><b>Command Center (Gen 2)</b><small>2-column bento layout, top KPI strip, color themes and silk-wave tab transitions.</small></button>
        </div></div>
        <div class="set-sec"><h3>Color Theme</h3><p class="desc">Theme presets (used by the Command Center style; the minimalist style keeps its matte look unless you pick another theme).</p>
        <div class="swatches">${PALETTES.map(([id, n, col]) => `<button class="swatch" data-pal="${id}"><i style="background:${col}"></i>${n}</button>`).join("")}</div></div>
${customizer ? customizerHtml() : ""}`;
      if (L && customizer) { // Aspect-Ratio Auto-Profiles sit with the customizer (before Typography & Density)
        const lay = L.layout; const bucket = L.bucket(); const names = profileNames(lay);
        const opts = (sel) => names.map((n) => `<option value="${esc(n)}" ${n === sel ? "selected" : ""}>${esc(n)}</option>`).join("");
        const typo = [...c.querySelectorAll(".set-sec")].find((x) => x.querySelector("h3")?.textContent.startsWith("Typography"));
        typo?.insertAdjacentHTML("beforebegin", `<div class="set-sec"><h3>Aspect-Ratio Auto-Profiles</h3><p class="desc">Each window shape remembers the layout profile you last used in it${lay.autoSwitchByAspect ? "" : " (auto-switch is OFF — turn it on under Layout Profiles)"}. Current window: <b>${esc(ASPECT_LABELS[bucket])}</b>.</p>
          <div class="grid5">${ASPECT_BUCKETS.map((b) => `<label class="field${b === bucket ? " cur" : ""}">${esc(ASPECT_LABELS[b])}<select data-abucket="${b}">${opts(lay.aspectProfiles[b])}</select><small>${BUCKET_HINT[b]}${b === bucket ? " · current" : ""}</small></label>`).join("")}</div></div>`);
        c.querySelectorAll("[data-abucket]").forEach((sel) => (sel.onchange = () => { L.setBucket(sel.dataset.abucket, sel.value); rerender("layout"); }));
      }
      const sync = () => {
        c.querySelectorAll("[data-style]").forEach((b) => b.classList.toggle("on", b.dataset.style === draft.style));
        c.querySelectorAll("[data-pal]").forEach((b) => b.classList.toggle("on", b.dataset.pal === draft.palette));
      };
      c.querySelectorAll("[data-style]").forEach((b) => (b.onclick = async () => { draft.style = b.dataset.style; sync(); applyStyle(draft.style, draft.palette); onStylePicked?.(draft.style); await persist({ style: draft.style }); }));
      c.querySelectorAll("[data-pal]").forEach((b) => (b.onclick = async () => { draft.palette = b.dataset.pal; sync(); applyStyle(draft.style, draft.palette); await persist({ palette: draft.palette }); }));
      sync();
      if (customizer) wireCustomizer(c);
    } else if (section === "layout") {
      if (!L) { c.innerHTML = ""; return; }
      const lay = L.layout; const names = profileNames(lay); const bucket = L.bucket();
      const opts = (sel) => names.map((n) => `<option value="${esc(n)}" ${n === sel ? "selected" : ""}>${esc(n)}</option>`).join("");
      const closed = PANEL_IDS.filter((p) => !listPanels(activeTree(lay)).includes(p));
      c.innerHTML = `<div class="set-sec"><h3>Layout Profiles</h3><p class="desc">Drag any panel's tab onto another pane: drop on an edge to split (left / right / top / bottom) or in the center to stack it as a tab. Drag splitters to resize. Every change is saved into the active profile.</p>
        <div style="display:grid;gap:8px;margin-bottom:12px">
          ${tog("data-llock", lay.locked, "🔒 Lock Layout", "Hides drag handles and fixes the splitters so nothing moves by accident (also on the top-bar padlock).")}
          ${tog("data-lauto", lay.autoSwitchByAspect, "Auto-switch by window aspect ratio", "Resizing the window or moving it to another monitor switches to the profile saved for that aspect bucket (200 ms debounce).")}
        </div>
        <div class="prof-list">${names.map((n) => `<div class="prof-row${n === lay.active ? " on" : ""}" data-prow="${esc(n)}"><span class="pn">${n === lay.active ? "● " : ""}${esc(n)}</span><span class="muted pk">${isBuiltinProfile(n) ? (lay.profiles[n] ? "built-in · edited" : "built-in") : "custom"}</span>
          <button class="btn sm" data-puse="${esc(n)}" ${n === lay.active ? "disabled" : ""}>Use</button>${isBuiltinProfile(n) ? "" : `<button class="btn sm" data-pren="${esc(n)}">Rename</button>`}<button class="btn sm" data-pdel="${esc(n)}" ${isBuiltinProfile(n) && !lay.profiles[n] ? "disabled" : ""}>${isBuiltinProfile(n) ? "Reset" : "Delete"}</button></div>`).join("")}</div>
        <div class="key-row" style="margin-top:10px"><input type="text" data-pnew maxlength="48" placeholder="New profile name (saves the current layout)"><button class="btn sm primary" data-psave>+ Save Profile</button><button class="btn sm" data-pexport>Export JSON</button><button class="btn sm" data-pimport>Import JSON…</button></div>
        ${closed.length ? `<p class="desc" style="margin-top:12px">Closed panels: ${closed.map((p) => `<button class="btn sm" data-preopen="${p}">+ ${esc(PANEL_TITLES[p])}</button>`).join(" ")}</p>` : ""}</div>`;
      const again = () => { rerender("layout"); rerender("appearance"); };
      c.querySelector("[data-llock]").onchange = (e) => { L.setLocked(e.target.checked); again(); };
      c.querySelector("[data-lauto]").onchange = (e) => { L.setAuto(e.target.checked); again(); };
      c.querySelectorAll("[data-puse]").forEach((b) => (b.onclick = () => { L.switchProfile(b.dataset.puse); again(); }));
      c.querySelectorAll("[data-pdel]").forEach((b) => (b.onclick = () => { L.remove(b.dataset.pdel); again(); }));
      c.querySelectorAll("[data-pren]").forEach((b) => (b.onclick = () => {
        const row = b.closest(".prof-row"); const from = b.dataset.pren;
        row.innerHTML = `<input type="text" class="pren-in" maxlength="48" value="${esc(from)}"><button class="btn sm primary">Rename</button><button class="btn sm">Cancel</button>`;
        const [inp, ok, cancel] = row.children; inp.focus(); inp.select();
        const go = () => { try { L.rename(from, inp.value); again(); } catch (err) { toast(err.message, { error: true }); } };
        ok.onclick = go; cancel.onclick = again; inp.onkeydown = (ev) => { if (ev.key === "Enter") go(); if (ev.key === "Escape") again(); };
      }));
      c.querySelector("[data-psave]").onclick = () => { try { L.saveAs(c.querySelector("[data-pnew]").value); again(); } catch (err) { toast(err.message, { error: true }); } };
      c.querySelector("[data-pexport]").onclick = () => L.exportJson();
      c.querySelector("[data-pimport]").onclick = () => L.importJson();
      c.querySelectorAll("[data-preopen]").forEach((b) => (b.onclick = () => { L.reopen(b.dataset.preopen); again(); }));
    } else if (section === "safety") {
      c.innerHTML = `<div class="set-sec"><h3>Account Safety Guards</h3><p class="desc">Enforced in code before every dispatch. Changes apply immediately after saving.</p>
        <div class="grid2">
          ${num("maxParallelWorkers", "Max parallel workers", 1, 12, "1–12 · default 6 (Full Tilt never exceeds this)")}
          ${num("localMaxConcurrent", "Local model concurrency", 1, 4, "1–4 · default 1 (protects VRAM / RAM)")}
          ${num("claudeMaxConcurrent", "Claude CLI max concurrent", 1, 10, "1–10 · default 3 on consumer login")}
          ${num("claudeCooldownSec", "Claude CLI cooldown (seconds)", 0, 120, "0–120 · default 5 between headless runs")}
        </div>
        <div style="display:grid;gap:8px;margin-top:12px">
          <label class="field">Default conversation permissions<select data-permission-default>${[["turbo","Turbo"],["review","Request Review"],["readonly","Read-Only"]].map(([id,label]) => `<option value="${id}" ${draft.safety.defaultPermissionMode === id ? "selected" : ""}>${label}</option>`).join("")}</select></label>
          ${tog('data-safety-b="claudeApiKeyMode"', draft.safety.claudeApiKeyMode, "Anthropic API key mode", "Use your Anthropic key (saved encrypted under Voice › Keys, or ANTHROPIC_API_KEY) for headless loops. Off = the key is stripped from claude.exe.")}
          ${tog('data-safety-b="preferSafePoolsForLoops"', draft.safety.preferSafePoolsForLoops, "Prefer safe pools for loops", "In automated loops, consumer claude.exe is ranked after the other eligible seats.")}
        </div>
        <div class="grid2" style="margin-top:12px"><label class="field">Local model<select data-localmodel><option value="">Auto-pick (smallest chat model)</option>${localModelOptions(provs)}</select><small>Discovered from Ollama / LM Studio.</small></label></div></div>`;
      c.querySelector("[data-permission-default]").onchange = e => { draft.safety.defaultPermissionMode = e.target.value; };
      c.querySelectorAll("[data-safety]").forEach((i) => (i.oninput = () => { draft.safety[i.dataset.safety] = Number(i.value); }));
      c.querySelectorAll("[data-safety-b]").forEach((i) => (i.onchange = () => { draft.safety[i.dataset.safetyB] = i.checked; }));
      const sel = c.querySelector("[data-localmodel]"); sel.value = draft.localModel; sel.onchange = () => { draft.localModel = sel.value; };
    } else if (section === "hardware") {
      c.innerHTML = `<div class="set-sec"><h3>Hardware &amp; Anti-Lockup Guards</h3><p class="desc">Detected once at startup (generic specs only). Checked in code before every worker start; live CPU / RAM / GPU / VRAM is also given to Queen Bee before each dispatch.</p>
        <div class="hw-specs" data-hw><div class="hw-spec">Detecting…</div></div>
        <div class="grid2">
          ${num("minFreeRamGb", "Min free RAM (GB)", 2, 32, "2–32 · default 6 — new workers queue below this")}
          ${num("maxGpuPct", "Max GPU load (%)", 50, 100, "50–100 · default 85 — holds back local / GPU-heavy work")}
          ${num("maxVramPct", "Max VRAM use (%)", 50, 100, "50–100 · default 85 — holds back local models")}
        </div>
        <div style="display:grid;gap:8px;margin-top:12px">
          ${tog('data-safety-b="singleHeavyTask"', draft.safety.singleHeavyTask !== false, "Single heavy task", "Only one heavy build / engine / GPU task at a time, so overlapping heavy jobs cannot lock up the machine.")}
        </div></div>`;
      c.querySelectorAll("[data-safety]").forEach((i) => (i.oninput = () => { draft.safety[i.dataset.safety] = Number(i.value); }));
      c.querySelectorAll("[data-safety-b]").forEach((i) => (i.onchange = () => { draft.safety[i.dataset.safetyB] = i.checked; }));
      api("/api/hardware").then((hw) => {
        const box = c.querySelector("[data-hw]"); if (!box) return;
        const sp = hw.specs || {}; const l = hw.live || {}; const f = (v, u = "%") => (v == null ? "n/a" : `${Math.round(v * 10) / 10}${u}`);
        box.innerHTML = [
          ["CPU", sp.cpuModel || "Unknown", `${sp.cpuCores ?? "?"} threads · ${f(l.cpuPct)} now`],
          ["RAM", f(sp.totalRamGb ?? l.ramTotalGb, " GB"), `${f(l.freeRamGb, " GB")} free · ${f(l.ramPct)} used`],
          ["GPU", sp.gpuModel || "Not detected", `${f(l.gpuPct)} load${l.gpuSource ? "" : " (live when metrics are on)"}`],
          ["VRAM", f(sp.vramTotalGb, " GB"), `${f(l.vramPct)} used`],
        ].map(([k, v, sub]) => `<div class="hw-spec">${esc(k)}<b title="${esc(v)}">${esc(v)}</b><span>${esc(sub)}</span></div>`).join("");
      }).catch(() => { const box = c.querySelector("[data-hw]"); if (box) box.innerHTML = `<div class="hw-spec">Hardware info unavailable</div>`; });
    } else if (section === "clis") {
      const clis = provs?.clis || {};
      c.innerHTML = `<div class="set-sec"><h3>CLI Path Overrides</h3><p class="desc">Leave empty to auto-discover. Only official, unmodified CLI binaries are launched.</p>
        <div class="grid2">${CLIS.map((k) => `<label class="field">${k}<input type="text" data-cli="${k}" placeholder="${esc(clis[k]?.found ? "auto-discovered" : "not found — set a path")}" value="${esc(draft.cliOverrides[k] || "")}"><small>${clis[k]?.found ? `found · ${esc(clis[k].status || clis[k].source || "")}${clis[k].version ? ` · v${esc(clis[k].version)}` : ""}` : "not installed"}</small></label>`).join("")}</div></div>
        <div class="set-sec"><h3>Local model servers</h3><p class="desc">${(provs?.localModels || []).map((l) => `${esc(longName(l.providerId))}: ${l.available ? `${l.models.length} model(s)` : "offline"}`).join(" · ") || "No local servers detected."}</p></div>`;
      c.querySelectorAll("[data-cli]").forEach((i) => (i.oninput = () => { draft.cliOverrides[i.dataset.cli] = i.value.trim(); }));
    } else if (section === "extensions") {
      // v1.2 Plugins, Skills, MCP & Cross-CLI Bridges: changes apply immediately (no "Save" needed).
      renderExtensions(c, { api, apiDelete, toast, onChanged: onExtensions });
    } else if (section === "council") {
      const ids = (provs?.providers || []).map((p) => p.id);
      const seatToggle = (list, id) => `<label class="toggle"><span><span style="color:${providerColor(id)}">●</span> ${esc(longName(id))}<small>${esc((provs?.providers || []).find((p) => p.id === id)?.available ? "available" : "not installed")}</small></span><input type="checkbox" class="sw" data-${list}="${esc(id)}" ${draft.council[list].includes(id) ? "checked" : ""}></label>`;
      c.innerHTML = `<div class="set-sec"><h3>Review Council seats</h3><p class="desc">Models that independently score finished work (scorecards appear in the Board &amp; Graph inspector).</p><div class="seats">${ids.map((id) => seatToggle("seats", id)).join("")}</div></div>
        <div class="set-sec"><h3>Quick Decision seats</h3><p class="desc">Fast single-seat checks used for small changes.</p><div class="seats">${ids.map((id) => seatToggle("quick", id)).join("")}</div></div>`;
      for (const list of ["seats", "quick"]) c.querySelectorAll(`[data-${list}]`).forEach((i) => (i.onchange = () => {
        const id = i.getAttribute(`data-${list}`);
        draft.council[list] = i.checked ? [...new Set([...draft.council[list], id])] : draft.council[list].filter((x) => x !== id);
      }));
    } else if (section === "voice") {
      const keyField = (prov, label, hint) => `<label class="field">${label}<span class="key-row"><input type="password" data-key="${prov}" placeholder="Paste key — saved encrypted, never shown again" autocomplete="off" spellcheck="false"><button type="button" class="btn sm" data-keysave="${prov}">Save key</button><button type="button" class="btn sm" data-keyclear="${prov}">Clear</button></span><small><span class="key-badge" data-keybadge="${prov}">checking…</span> ${hint}</small></label>`;
      c.innerHTML = `<div class="set-sec"><h3>Voice Agent</h3><p class="desc">Hold ${esc(draft.voice.pushToTalkKey || "Space")} in the chat to talk to Queen Bee, or click the mic for hands-free (auto-mutes after silence).</p>
        <div class="grid2"><label class="field">Mode<select data-vmode><option value="realtime">OpenAI Realtime GPT Voice (your key)</option><option value="local">Free Local Voice (browser speech)</option></select><small>Without an OpenAI key, GPT Voice falls back to local voice automatically.</small></label>
        <label class="field">Realtime model<select data-vmodel><option value="gpt-realtime-mini">gpt-realtime-mini (fast, low cost)</option><option value="gpt-realtime">gpt-realtime (best quality)</option></select><small>Used only in OpenAI Realtime mode.</small></label>
        <label class="field">Auto-mute after silence (seconds)<input type="number" min="5" max="300" step="1" data-vmute value="${esc(draft.voice.autoMuteSec)}"><small>5–300 · default 20 (hands-free mode)</small></label>
        <label class="field">Push-to-talk key<select data-vkey>${PTT_KEYS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>Works while the chat tab is open and no text field is focused.</small></label></div>
        <div style="display:grid;gap:8px;margin-top:12px">${tog("data-vptt", draft.voice.pushToTalk, "Push-to-Talk", "Hold the key to talk; release to send.")}</div></div>
        <div class="set-sec"><h3>API Keys (encrypted)</h3><p class="desc">Stored only on this computer, encrypted with Windows DPAPI (your user account). Never written to settings files, never logged, never sent to the browser.</p>
        <div class="grid2">${keyField("openai", "OpenAI API key", "for GPT Voice")}${keyField("anthropic", "Anthropic API key", "for Anthropic API key mode only")}</div></div>`;
      const m = c.querySelector("[data-vmode]"); m.value = draft.voice.mode === "local" ? "local" : "realtime"; m.onchange = () => { draft.voice.mode = m.value; };
      const md = c.querySelector("[data-vmodel]"); md.value = draft.voice.realtimeModel || "gpt-realtime-mini"; md.onchange = () => { draft.voice.realtimeModel = md.value; };
      const k = c.querySelector("[data-vkey]"); k.value = draft.voice.pushToTalkKey || "Space"; k.onchange = () => { draft.voice.pushToTalkKey = k.value; };
      c.querySelector("[data-vmute]").oninput = (e) => { draft.voice.autoMuteSec = Number(e.target.value); };
      c.querySelector("[data-vptt]").onchange = (e) => { draft.voice.pushToTalk = e.target.checked; };
      const badges = (st) => {
        for (const [prov, has] of [["openai", st.hasOpenAiKey], ["anthropic", st.hasAnthropicKey]]) {
          const b = c.querySelector(`[data-keybadge="${prov}"]`); if (!b) continue;
          b.textContent = has ? "Key saved (encrypted)" : "No key"; b.classList.toggle("ok", Boolean(has));
        }
      };
      api("/api/voice/status").then(badges).catch(() => {});
      c.querySelectorAll("[data-keysave]").forEach((b) => (b.onclick = async () => {
        const prov = b.dataset.keysave; const inp = c.querySelector(`[data-key="${prov}"]`);
        const v = inp.value.trim(); inp.value = "";
        if (!v) { toast("Paste a key first", { error: true }); return; }
        try { badges(await api("/api/voice/key", { provider: prov, apiKey: v })); toast(`${prov === "openai" ? "OpenAI" : "Anthropic"} key saved (encrypted)`); onSaved?.(); } catch (e) { toast(e.message, { error: true }); }
      }));
      c.querySelectorAll("[data-keyclear]").forEach((b) => (b.onclick = async () => {
        try { badges(await api("/api/voice/key", { provider: b.dataset.keyclear, clear: true })); toast("Key removed"); onSaved?.(); } catch (e) { toast(e.message, { error: true }); }
      }));
    } else {
      const st = getState();
      c.innerHTML = `<div class="set-sec"><h3>Display name</h3><p class="desc">Shown on your chat messages (stays on this computer).</p><div class="grid2"><label class="field">Name<input type="text" data-name maxlength="40" placeholder="You" value="${esc(draft.displayName)}"></label></div></div>
        <div class="set-sec"><h3>Data &amp; Sync</h3><p class="desc">Storage mode: <b>${esc(st.storage || "standalone")}</b>. Toggle Sync Antigravity from the top bar (↻).</p>
        <p class="desc">Zero telemetry: nothing is sent anywhere; state is kept in this computer's app-data folder.${st.recovery?.status === "corrupt" ? ` A corrupt state file was backed up on startup.` : ""}</p></div>`;
      c.querySelector("[data-name]").oninput = (e) => { draft.displayName = e.target.value; };
    }
  }

  function customizerHtml() {
    const ap = customizer.appearance;
    const rng = (k, label, min, max, unit, hint) => `<label class="field">${label} <b class="rv" data-apv="${k}">${ap[k]}${unit}</b><input type="range" class="rng" data-ap="${k}" data-unit="${unit}" min="${min}" max="${max}" step="1" value="${ap[k]}"><small>${hint}</small></label>`;
    const pc = { ...DEFAULT_PROVIDER_COLORS, ...ap.providerColors };
    return `<div class="set-sec"><h3>Seasonal Weather &amp; Critters</h3><p class="desc">Same as the top-bar season swapper. Off = no animation at all (0% CPU).</p>
      <div class="swatches">${SEASONS.map((s) => `<button class="swatch" data-seasonpick="${s}"><span>${SEASON_ICON[s]}</span>${SEASON_LABEL[s]}</button>`).join("")}</div></div>
      <div class="set-sec"><h3>Dividers &amp; Panel Glass</h3><p class="desc">Splitter lines between docked panes, and frosted panels over patterns / images (text stays on a tinted panel, so it remains legible).</p><div class="grid3">
        <label class="field">Divider line color<span class="key-row"><input type="color" class="clr" data-apc="dividerColor" value="${esc(ap.dividerColor)}"><code data-apv="dividerColor">${esc(ap.dividerColor)}</code><button type="button" class="btn sm" data-apreset="dividerColor">Theme</button></span><small>#3c4043 default (follows the color theme)</small></label>
        ${rng("dividerWidth", "Divider thickness", 1, 4, "px", "1–4 px")}
        ${rng("panelAlpha", "Panel opacity (glass)", 0, 100, "%", "100% = solid · lower = see-through")}
        ${rng("panelBlur", "Backdrop blur", 0, 24, "px", "0–24 px")}
        ${rng("bgDim", "Background dimming", 0, 90, "%", "0–90% darker behind the panels")}</div></div>
      <div class="set-sec"><h3>Background Surface</h3><p class="desc">Solid theme color, a subtle pattern, or your own image (stored only in this computer's app-data folder).</p>
        <div class="swatches" data-surfaces>${[["solid", "Solid"], ["pattern", "Pattern"], ["image", "Custom Image"]].map(([k, l]) => `<button class="swatch" data-surface="${k}">${l}</button>`).join("")}</div>
        <div class="pat-grid">${Object.entries(PATTERN_LABELS).map(([k, l]) => `<button class="pat" data-pattern="${k}"><i class="pat-prev" data-pat="${k}"></i>${l}</button>`).join("")}</div>
        <div class="key-row" style="margin-top:10px"><button type="button" class="btn sm" data-bgpick>Choose image…</button><button type="button" class="btn sm" data-bgclear>Clear</button><span class="muted" data-bgstat>${ap.bgImage ? `Custom image set (${esc(ap.bgImage.ext.toUpperCase())})` : "No custom image · PNG / JPEG / WebP / GIF up to 8 MB"}</span><input type="file" data-bgfile accept="image/png,image/jpeg,image/webp,image/gif" hidden></div></div>
      <div class="set-sec"><h3>Provider Bar Colors</h3><p class="desc">Usage bars, model cards and bee badges.</p>
        <div class="prov-colors">${PROVIDER_COLOR_KEYS.map((k) => `<label class="pcol"><input type="color" class="clr" data-pcolor="${k}" value="${esc(pc[k])}"><span>${esc(PROVIDER_COLOR_NAMES[k])}</span></label>`).join("")}<button type="button" class="btn sm" data-pcreset>Reset Defaults</button></div></div>
      <div class="set-sec"><h3>Typography &amp; Density</h3><div class="grid3">
        <label class="field">Font family<select data-apsel="font">${Object.entries(FONT_LABELS).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>UI text (code stays monospace)</small></label>
        <label class="field">Density<select data-apsel="density">${Object.entries(DENSITY_LABELS).map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("")}</select><small>Pane headers & spacing</small></label>
        ${rng("scale", "UI scale", 85, 120, "%", "85–120%")}</div></div>`;
  }

  function wireCustomizer(c) {
    const ap = () => customizer.appearance;
    const sync = () => {
      const a = ap();
      c.querySelectorAll("[data-seasonpick]").forEach((b) => b.classList.toggle("on", b.dataset.seasonpick === a.season));
      c.querySelectorAll("[data-surface]").forEach((b) => b.classList.toggle("on", b.dataset.surface === (a.surface === "image" && !a.bgImage ? "image" : a.surface)));
      c.querySelectorAll("[data-pattern]").forEach((b) => b.classList.toggle("on", b.dataset.pattern === a.pattern));
      c.querySelectorAll("[data-apsel]").forEach((s) => { s.value = a[s.dataset.apsel]; });
      const st = c.querySelector("[data-bgstat]"); if (st) st.textContent = a.bgImage ? `Custom image set (${a.bgImage.ext.toUpperCase()})` : "No custom image · PNG / JPEG / WebP / GIF up to 8 MB";
      const dv = c.querySelector('[data-apv="dividerColor"]'); if (dv) dv.textContent = a.dividerColor;
    };
    c.querySelectorAll("[data-seasonpick]").forEach((b) => (b.onclick = () => { customizer.setSeason(b.dataset.seasonpick); sync(); }));
    c.querySelectorAll("[data-ap]").forEach((r) => (r.oninput = () => { const k = r.dataset.ap; c.querySelector(`[data-apv="${k}"]`).textContent = `${r.value}${r.dataset.unit}`; customizer.set({ [k]: Number(r.value) }); }));
    c.querySelectorAll("[data-apc]").forEach((i) => (i.oninput = () => { customizer.set({ [i.dataset.apc]: i.value }); sync(); }));
    c.querySelectorAll("[data-apreset]").forEach((b) => (b.onclick = () => { const k = b.dataset.apreset; customizer.set({ [k]: DEFAULT_APPEARANCE[k] }); const i = c.querySelector(`[data-apc="${k}"]`); if (i) i.value = DEFAULT_APPEARANCE[k]; sync(); }));
    c.querySelectorAll("[data-apsel]").forEach((s) => (s.onchange = () => customizer.set({ [s.dataset.apsel]: s.value })));
    c.querySelectorAll("[data-surface]").forEach((b) => (b.onclick = () => {
      const k = b.dataset.surface;
      if (k === "image" && !ap().bgImage) { c.querySelector("[data-bgfile]").click(); return; }
      customizer.set({ surface: k, ...(k === "pattern" && ap().pattern === "none" ? { pattern: "hex" } : {}) }); sync();
    }));
    c.querySelectorAll("[data-pattern]").forEach((b) => (b.onclick = () => { customizer.set({ pattern: b.dataset.pattern, surface: "pattern" }); sync(); }));
    c.querySelector("[data-bgpick]").onclick = () => c.querySelector("[data-bgfile]").click();
    c.querySelector("[data-bgfile]").onchange = async (e) => {
      const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
      try { await customizer.uploadBackground(f); toast("Background image set"); } catch (err) { toast(err.message, { error: true }); }
      sync();
    };
    c.querySelector("[data-bgclear]").onclick = async () => { try { await customizer.clearBackground(); toast("Background image cleared"); } catch (err) { toast(err.message, { error: true }); } sync(); };
    c.querySelectorAll("[data-pcolor]").forEach((i) => (i.oninput = () => { customizer.set({ providerColors: { ...ap().providerColors, [i.dataset.pcolor]: i.value } }); }));
    c.querySelector("[data-pcreset]").onclick = () => { customizer.set({ providerColors: {} }); c.querySelectorAll("[data-pcolor]").forEach((i) => { i.value = DEFAULT_PROVIDER_COLORS[i.dataset.pcolor]; }); };
    sync();
  }

  function localModelOptions(provs) {
    const out = [];
    for (const l of provs?.localModels || []) for (const m of l.models || []) out.push(`<option value="${esc(m)}">${esc(m)} · ${esc(longName(l.providerId))}</option>`);
    return out.join("");
  }

  async function persist(patch) {
    try { await api("/api/settings", patch); onSaved?.(); } catch (e) { toast(e.message, { error: true }); }
  }

  async function save() {
    const msg = back.querySelector("[data-msg]");
    try {
      const cliOverrides = Object.fromEntries(Object.entries(draft.cliOverrides).filter(([, v]) => v));
      await api("/api/settings", { style: draft.style, palette: draft.palette, displayName: draft.displayName, safety: draft.safety, localModel: draft.localModel, cliOverrides, council: draft.council, voice: { mode: draft.voice.mode, realtimeModel: draft.voice.realtimeModel, pushToTalk: draft.voice.pushToTalk, pushToTalkKey: draft.voice.pushToTalkKey, autoMuteSec: draft.voice.autoMuteSec } });
      msg.textContent = "Saved"; msg.className = "set-msg ok";
      onSaved?.();
    } catch (e) { msg.textContent = e.message; msg.className = "set-msg err"; }
  }

  return { open, close, get isOpen() { return !back.hidden && Boolean(back.querySelector(".modal:not(.small)")); } };
}
