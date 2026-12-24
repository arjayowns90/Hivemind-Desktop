// v2.8.4 (HST-12) "Image tools" strip on the MODEL CONTROLS title bar: Nano Banana's own cooldown and the local GPU generator. These
// are not model quotas, so they sit outside the Weekly / 5-hour bars. Plain DOM text only (GPU-00: no canvas, no filter).
// The server sends a change once (SSE "tool_cooldowns"); the time left is counted down here, every 30 seconds.

export const COUNTDOWN_TICK_MS = 30_000;

/** Pure: "4h 21m" | "12m" | "under 1m" for the time left. */
export function timeLeft(ms) {
  if (!(ms > 0)) return "";
  if (ms < 60_000) return "under 1m";
  const min = Math.ceil(ms / 60_000); const h = Math.floor(min / 60);
  return h ? `${h}h ${String(min % 60).padStart(2, "0")}m` : `${min}m`;
}

const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** Pure: what the Nano Banana pill says. geminiSeat false = there is no Gemini sign-in that could paint. */
export function nanoBananaView(n, { now = Date.now(), geminiSeat = true } = {}) {
  const left = Number(n?.resetsAt) - now;
  if (n?.status === "cooling_down" && left > 0) {
    const t = `${n.estimated ? "~" : ""}${timeLeft(left)}`;
    return { state: "cooling", value: `Cooling · ${t}`, short: t, clear: true, tip: `Nano Banana (Gemini's image tool) hit its own limit. Gemini's text quota is not affected.${n.estimated ? " No reset time was given, so this is an estimate." : ""}${n.lastError ? ` Last message: ${n.lastError}` : ""}` };
  }
  if (!geminiSeat) return { state: "off", value: "Not set up", short: "Off", clear: false, tip: "Nano Banana needs a Gemini (Antigravity) sign-in" };
  const seen = Number(n?.imagesObserved) || 0;
  return { state: "ready", value: seen ? `Ready · ${seen}` : "Ready", short: "Ready", clear: false, tip: `Nano Banana (Gemini's image tool) is ready.${seen ? ` Hivemind saw ${count(seen, "picture")} in this window.` : ""}` };
}

/** Pure: what the Local GPU pill says. */
export function localImageView(l) {
  const made = Number(l?.imagesGenerated) || 0;
  const about = `${l?.modelLabel ? `${l.modelLabel} on this PC's graphics card` : "The image generator on this PC"}.${made ? ` ${count(made, "picture")} made so far.` : ""}`;
  if (l?.enabled === false) return { state: "off", value: "Off", short: "Off", tip: "The local image generator is switched off in Settings › Local Image Generator" };
  if (l?.status === "busy") return { state: "busy", value: l.queueLength ? `Busy (${l.queueLength} queued)` : "Busy", short: "Busy", tip: `${about} It paints one picture at a time.` };
  if (l?.status === "ready") return { state: "ready", value: "Ready · ∞", short: "∞", tip: `${about} No usage limit.` };
  return { state: "off", value: "Not set up", short: "Off", tip: l?.error || "Choose its folder in Settings › Local Image Generator" };
}

/** createToolCooldowns({ el, api, toast, geminiSeat() -> boolean, openSettings() }) -> { update(snapshot), render(), load(), destroy() } */
export function createToolCooldowns({ el, api, toast = () => {}, geminiSeat = () => true, openSettings = () => {}, now = Date.now }) {
  let snap = null; let at = 0;
  const doc = el.ownerDocument;
  const make = (tag, cls, text = "") => { const x = doc.createElement(tag); x.className = cls; if (text) x.textContent = text; return x; };
  const pill = (tool, label, short) => {
    const box = make(tool === "local_image" ? "button" : "span", "tc-pill"); box.dataset.tool = tool; if (tool === "local_image") box.type = "button";
    const value = make("span", "tc-val"); const brief = make("span", "tc-brief"); const dot = make("i", "tc-dot"); dot.setAttribute("aria-hidden", "true"); brief.setAttribute("aria-hidden", "true");
    box.append(dot, make("b", "tc-name", label), make("b", "tc-abbr", short), value, brief);
    el.append(box);
    if (tool !== "local_image") box.setAttribute("role", "group"); // a plain span may not carry a name
    return { box, value, brief, label };
  };
  el.replaceChildren();
  const nano = pill("nano_banana", "Nano Banana", "NB"); const local = pill("local_image", "Local GPU", "GPU");
  for (const p of [nano, local]) p.box.querySelector(".tc-abbr").setAttribute("aria-hidden", "true");
  const clear = make("button", "tc-x", "×"); clear.type = "button"; clear.setAttribute("aria-label", "Clear the Nano Banana cooldown"); clear.dataset.tip = "Clear: use Nano Banana again now"; clear.hidden = true;
  nano.box.append(clear);
  // only real changes touch the DOM
  const set = (node, prop, v) => { if (node[prop] !== v) node[prop] = v; };
  const show = (p, v) => {
    set(p.value, "textContent", v.value); set(p.brief, "textContent", v.short);
    if (p.box.dataset.state !== v.state) p.box.dataset.state = v.state;
    if (p.box.dataset.tip !== v.tip) p.box.dataset.tip = v.tip;
    const spoken = `${p.label}: ${v.value}`; if (p.box.getAttribute("aria-label") !== spoken) p.box.setAttribute("aria-label", spoken); // narrow bars hide the words
  };
  function render() {
    if (!snap) return;
    const n = nanoBananaView(snap.nano_banana, { now: now(), geminiSeat: geminiSeat() });
    show(nano, n); set(clear, "hidden", !n.clear); show(local, localImageView(snap.local_image)); set(el, "hidden", false);
  }
  /** Older answers (a slow GET after a newer SSE event) never win. */
  function update(next) { if (!next?.nano_banana || !next?.local_image || Number(next.at) < at) return; snap = next; at = Number(next.at) || 0; render(); }
  const load = async () => { try { update(await api("/api/tool-cooldowns")); } catch { /* the next SSE event brings it */ } };
  clear.addEventListener("click", async (e) => {
    e.stopPropagation(); clear.disabled = true;
    try { update(await api("/api/tool-cooldowns/reset", { tool: "nano_banana", action: "clear" })); } catch (err) { toast(err.message, { error: true }); } finally { clear.disabled = false; }
  });
  local.box.addEventListener("click", () => openSettings());
  const tick = setInterval(render, COUNTDOWN_TICK_MS);
  return { update, render, load, snapshot: () => snap, destroy() { clearInterval(tick); el.replaceChildren(); } };
}
