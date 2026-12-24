// v2.8.4 (WRK-25) Settings › Local Image Generator: the folder of the generator on this PC, on / off, default steps and size,
// and a manual switch for Nano Banana's cooldown. Opening the page only looks at files; it never starts the generator.
import { nanoBananaView } from "./tool_cooldowns.js";

const SIZES = Object.freeze([["", "Generator default"], ["1024x1024", "Square · 1024 × 1024"], ["1280x768", "Wide · 1280 × 768"], ["768x1280", "Tall · 768 × 1280"], ["768x768", "Small square · 768 × 768"], ["512x512", "Fast draft · 512 × 512"]]);

/** Pure: the status line. */
export function localImageStatusLine(s) {
  if (!s) return { ok: false, text: "Checking…" };
  if (s.enabled === false) return { ok: false, text: "Switched off" };
  if (s.ready) return { ok: true, text: `Ready · ${s.modelLabel || "local model"}${s.source && s.source !== "saved" ? ` · found automatically` : ""}${s.state === "busy" ? ` · painting${s.queueLength ? `, ${s.queueLength} waiting` : ""}` : ""}` };
  if (s.found) return { ok: false, text: `Found ${s.found.modelLabel || "a generator"} at ${s.found.dir}. Check the folder and press Save to use it.` };
  return { ok: false, text: s.missing || !s.error ? "Not set up. Choose the folder that holds the generator's config.json, or press Detect." : `Cannot be used: ${s.error}` };
}
/** Pure: the size menu's value for the saved width / height ("" = the generator's own). */
export const sizeValue = (li) => (li?.width && li?.height ? `${li.width}x${li.height}` : "");

export function localImagePanelHtml({ settings = {}, canBrowse = false } = {}, esc) {
  const li = settings.localImage || {}; const size = sizeValue(li);
  const sizes = SIZES.some(([v]) => v === size) ? SIZES : [...SIZES, [size, size.replace("x", " × ")]];
  const row = (title, hint, ctl) => `<div class="opt-row"><div class="opt-row-info"><span class="opt-row-title">${title}</span><span class="opt-row-hint">${hint}</span></div><div class="opt-row-ctl">${ctl}</div></div>`;
  return `<div class="set-sec" data-local-image><h3>Local Image Generator</h3><p class="desc">Paints pictures on this PC's graphics card with stable-diffusion.cpp: no account and no usage limit. Bees use it when Nano Banana is cooling down or when you pick “Local GPU”. It paints one picture at a time and never together with a local AI model.</p>
    <div class="opt-card">
      <label class="toggle"><span>Use the local image generator<small>Off: pictures come from Nano Banana or your API keys only.</small></span><input type="checkbox" class="sw" data-li-enabled ${li.enabled !== false ? "checked" : ""}></label>
      <div class="opt-row opt-row-stack"><div class="opt-row-info"><span class="opt-row-title">Folder</span><span class="opt-row-hint" data-li-status role="status">Checking…</span></div>
        <div class="path-row"><input type="text" data-li-dir aria-label="Folder of the local image generator" spellcheck="false" autocomplete="off" maxlength="1024" placeholder="Folder that holds config.json">${canBrowse ? '<button type="button" class="btn sm" data-li-browse>Browse</button>' : ""}<button type="button" class="btn sm" data-li-save>Save</button><button type="button" class="btn sm" data-li-detect>Detect</button></div></div>
      ${row("Default size", "Used when a request does not name a size.", `<select data-li-size aria-label="Default picture size">${sizes.map(([v, l]) => `<option value="${esc(v)}"${v === size ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>`)}
      ${row("Default steps", "More steps take longer. Empty uses the generator's own number.", `<input type="number" data-li-steps aria-label="Default steps" min="1" max="30" step="1" value="${esc(li.steps ?? "")}" placeholder="auto">`)}
    </div></div>
    <div class="set-sec"><h3>Nano Banana cooldown</h3><p class="desc">Gemini's image tool has a limit of its own. Hivemind notices it when a picture fails; change it here if it got that wrong.</p>
    <div class="opt-card">${row("Nano Banana", '<span data-li-nano>Checking…</span>', '<button type="button" class="btn sm" data-li-mark>Mark as cooling down</button><button type="button" class="btn sm" data-li-clear>Clear</button>')}</div></div>`;
}

export function mountLocalImagePanel(c, { api, toast, esc, pickFolder = null, settings = {}, canBrowse = Boolean(pickFolder), onSettings = () => {} }) {
  c.innerHTML = localImagePanelHtml({ settings, canBrowse }, esc);
  const $ = (s) => c.querySelector(s); const alive = () => c.isConnected;
  const dir = $("[data-li-dir]"); const line = $("[data-li-status]");
  const say = (text, cls = "") => { line.textContent = text; line.className = `opt-row-hint${cls ? ` ${cls}` : ""}`; };
  const paint = (s, { folder = true } = {}) => { if (!alive()) return; const v = localImageStatusLine(s); say(v.text, v.ok ? "ok" : s?.error && !s.missing && !s.found ? "err" : ""); if (folder) dir.value = s?.dir || ""; };
  const paintNano = (snap) => { if (!alive() || !snap) return; const v = nanoBananaView(snap.nano_banana); $("[data-li-nano]").textContent = v.value; $("[data-li-clear]").disabled = !v.clear; $("[data-li-mark]").disabled = v.clear; };
  const run = async (fn) => { const b = [...c.querySelectorAll("button")]; b.forEach((x) => { x.disabled = true; }); try { await fn(); } catch (e) { if (alive()) say(e.message, "err"); } finally { b.forEach((x) => { x.disabled = false; }); api("/api/tool-cooldowns").then(paintNano).catch(() => {}); } };
  const saveDir = (path) => run(async () => { say("Checking the files…"); paint(await api("/api/local-image/dir", { path })); toast(path ? "Folder saved" : "Back to automatic", { ms: 1600 }); });
  let cur = settings.localImage || {}; // what the server saved last: a refused change goes back to this
  let saving = Promise.resolve(); let last = 0; let refused = false;
  /** One save after the other, so an older answer never overwrites a newer one. After a refusal the controls show what is saved, once no newer change waits. */
  const saveSettings = (patch) => {
    const n = ++last;
    saving = saving.then(async () => {
      let saved = null;
      try { saved = await api("/api/settings", { localImage: patch }); cur = saved?.localImage || { ...cur, ...patch }; } catch (e) { refused = true; toast(e.message, { error: true }); }
      if (refused && n === last) { refused = false; $("[data-li-enabled]").checked = cur.enabled !== false; $("[data-li-size]").value = sizeValue(cur); $("[data-li-steps]").value = cur.steps ?? ""; }
      if (!saved) return;
      onSettings(saved);
      paint(await api("/api/local-image/status"), { folder: false });
    }).catch((e) => { if (alive()) say(e.message, "err"); }); // it is saved; only the status line is unknown
  };
  $("[data-li-enabled]").onchange = (e) => saveSettings({ enabled: e.target.checked });
  $("[data-li-size]").onchange = (e) => { const [w, h] = e.target.value ? e.target.value.split("x").map(Number) : [null, null]; saveSettings({ width: w, height: h }); };
  $("[data-li-steps]").onchange = (e) => { const v = e.target.value.trim(); saveSettings({ steps: v === "" ? null : Number(v) }); };
  $("[data-li-save]").onclick = () => void saveDir(dir.value.trim() || null);
  dir.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void saveDir(dir.value.trim() || null); } };
  if (canBrowse) $("[data-li-browse]").onclick = async () => { const p = await pickFolder("Folder of the local image generator").catch((e) => { toast(e.message, { error: true }); return null; }); if (p && alive()) { dir.value = p; void saveDir(p); } };
  $("[data-li-detect]").onclick = () => void run(async () => { 
    say("Looking…"); const s = await api("/api/local-image/status"); const r = await api("/api/local-image/detect", {});
    if (!r.ok) { paint(s, { folder: false }); toast(r.error, { ms: 3000 }); return; }
    if (s.ready && s.dir === r.dir) { paint(s); toast("Found: this folder is already in use", { ms: 2200 }); return; }
    if (alive()) { dir.value = r.dir; say(`Found ${r.modelLabel || "a generator"}. Press Save to use this folder.`, "ok"); }
  });
  const nano = (action) => run(async () => { paintNano(await api("/api/tool-cooldowns/reset", { tool: "nano_banana", action })); });
  $("[data-li-mark]").onclick = () => void nano("mark"); $("[data-li-clear]").onclick = () => void nano("clear");
  api("/api/local-image/status").then((s) => paint(s)).catch((e) => { if (alive()) say(e.message, "err"); });
  api("/api/tool-cooldowns").then(paintNano).catch(() => {});
}
