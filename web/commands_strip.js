// v1.2 Commands strip (13th dockable panel "commands"): compact pills that edit the chat composer's leading slash
// prefix. Provider pills set / replace / toggle the leading "/x " worker shortcut, effort pills set / replace / toggle
// "/low|/med|/high|/extra", and the context pill inserts "[context: ]" with the caret inside the brackets.
// The prefix helpers are pure (no DOM) so they can be unit-tested in Node.

/** Every provider shortcut the router understands (server/router.mjs SLASH_PROVIDERS). */
export const PROVIDER_CMDS = Object.freeze(["/g", "/o", "/a", "/f", "/n", "/q", "/qwen", "/c", "/copilot", "/l", "/local", "/ollama", "/d", "/aider", "/oc", "/opencode"]);
export const EFFORT_CMDS = Object.freeze(["/low", "/med", "/high", "/extra"]);

/** Strip pills: [cmd, label, provider color key, tip]. */
export const PROVIDER_PILLS = Object.freeze([
  ["/g", "G-Opus", "gclaude", "G-Opus — Google Claude worker"],
  ["/o", "Opus", "claude", "Opus — Claude CLI Opus worker"],
  ["/a", "Astra", "codex", "Astra — Codex CLI worker"],
  ["/f", "Fable", "fable", "Fable — Claude CLI Fable worker"],
  ["/n", "Neon", "gemini", "Neon — Gemini Neon worker"],
  ["/q", "Qwen", "qwen", "Qwen — Qwen Code CLI worker"],
  ["/c", "Copilot", "copilot", "Copilot — GitHub Copilot CLI worker"],
  ["/l", "Local", "local", "Local — best local model server"],
]);
export const EFFORT_PILLS = Object.freeze([
  ["/low", "Low effort"], ["/med", "Medium effort"], ["/high", "High effort"], ["/extra", "Extra-high effort"],
]);
export const CONTEXT_OPEN = "[context: ";

/** Split the leading shortcuts off a composer value: { prov, effort, rest } (at most one of each, max 3 tokens). */
export function splitLead(value) {
  let rest = String(value ?? "").replace(/^\s+/, "");
  let prov = null; let effort = null;
  for (let i = 0; i < 3; i++) {
    const m = /^(\/[a-z]+)(?=\s|$)/i.exec(rest);
    if (!m) break;
    const tok = m[1].toLowerCase();
    if (!prov && PROVIDER_CMDS.includes(tok)) prov = tok;
    else if (!effort && EFFORT_CMDS.includes(tok)) effort = tok;
    else break;
    rest = rest.slice(m[1].length).replace(/^\s+/, "");
  }
  return { prov, effort, rest };
}
/** Rebuild "<prov> <effort> rest" (provider always first, single spaces). */
export function joinLead({ prov, effort, rest }) {
  const head = [prov, effort].filter(Boolean).join(" ");
  return head ? `${head} ${rest || ""}` : String(rest || "");
}
/** Provider pill: set it, replace another provider, or toggle it off when it is already the leading provider. */
export function toggleProvider(value, cmd) {
  const p = splitLead(value);
  return joinLead({ ...p, prov: p.prov === cmd ? null : cmd });
}
/** Effort pill: set / replace / toggle the effort shortcut (kept after the provider shortcut). */
export function toggleEffort(value, cmd) {
  const p = splitLead(value);
  return joinLead({ ...p, effort: p.effort === cmd ? null : cmd });
}
/**
 * Context pill: insert "[context: <selection>]" at the selection (never inside the leading shortcut prefix).
 * Returns { value, caret } with the caret just before the closing bracket.
 */
export function insertContext(value, start = String(value ?? "").length, end = start) {
  const v = String(value ?? "");
  const lead = v.length - splitLead(v).rest.length;
  let a = Math.max(0, Math.min(v.length, Number(start) || 0)); let b = Math.max(a, Math.min(v.length, Number(end) || 0));
  if (a < lead) { a = lead; b = Math.max(b, lead); }
  const sel = v.slice(a, b);
  const pad = a > 0 && !/\s$/.test(v.slice(0, a)) ? " " : "";
  const ins = `${pad}${CONTEXT_OPEN}${sel}]`;
  return { value: v.slice(0, a) + ins + v.slice(b), caret: a + ins.length - 1 };
}

const escAttr = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Strip markup. `color(key)` returns the live provider color; `active` = splitLead() of the current composer value. */
export function commandsHtml(color, active = { prov: null, effort: null }) {
  const prov = PROVIDER_PILLS.map(([cmd, label, key, tip]) => `<button type="button" class="cmd${active.prov === cmd ? " on" : ""}" data-cmd="${cmd}" data-kind="provider" data-pid="${key}" style="--cc:${escAttr(color(key))}" data-tip="${escAttr(`${tip} · click to set / remove ${cmd}`)}"><i class="cdot" aria-hidden="true"></i><code>${cmd}</code><span class="lbl">${escAttr(label)}</span></button>`).join("");
  const eff = EFFORT_PILLS.map(([cmd, tip]) => `<button type="button" class="cmd eff${active.effort === cmd ? " on" : ""}" data-cmd="${cmd}" data-kind="effort" data-tip="${escAttr(`${tip} · click to set / remove ${cmd}`)}"><code>${cmd}</code></button>`).join("");
  const ctx = `<button type="button" class="cmd ctx" data-kind="context" data-tip="Attach context — inserts [context: ] with the cursor inside the brackets"><code>[context: …]</code></button>`;
  return `<span class="cmd-group">${prov}</span><span class="cmd-sep" aria-hidden="true"></span><span class="cmd-group">${eff}</span><span class="cmd-sep" aria-hidden="true"></span><span class="cmd-group">${ctx}</span>`;
}

/**
 * Wire the strip: createCommandsStrip(stripEl, { input: () => textarea, color, beforeEdit })
 * beforeEdit() runs first (e.g. bring the Chat panel into view). Returns { render }.
 */
export function createCommandsStrip(strip, { input, color, beforeEdit } = {}) {
  const render = () => { const el = input?.(); strip.innerHTML = commandsHtml(color, el ? splitLead(el.value) : {}); };
  strip.addEventListener("mousedown", (e) => { if (e.target.closest(".cmd")) e.preventDefault(); }); // keep the composer's caret / focus
  strip.addEventListener("click", (e) => {
    const b = e.target.closest(".cmd"); if (!b) return;
    beforeEdit?.();
    const el = input?.(); if (!el) return;
    const kind = b.dataset.kind;
    if (kind === "context") {
      const r = insertContext(el.value, el.selectionStart, el.selectionEnd);
      el.value = r.value; el.focus(); el.setSelectionRange(r.caret, r.caret);
    } else {
      el.value = kind === "provider" ? toggleProvider(el.value, b.dataset.cmd) : toggleEffort(el.value, b.dataset.cmd);
      el.focus(); el.setSelectionRange(el.value.length, el.value.length);
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    render();
  });
  input?.()?.addEventListener("input", () => { const p = splitLead(input().value); for (const b of strip.querySelectorAll(".cmd[data-cmd]")) b.classList.toggle("on", b.dataset.cmd === (b.dataset.kind === "provider" ? p.prov : p.effort)); });
  render();
  return { render };
}
