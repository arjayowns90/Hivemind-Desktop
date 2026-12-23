// v1.2.3 Wave 2: Discord-style Keybinds. A keybind is one row { id, action, shortcut, enabled }; the rows are saved in
// settings.keybinds (validated by server/state_store.mjs with normalizeKeybinds) and turned into a live key map by
// buildKeymap() (web/app.js dispatches keyboard shortcuts, web/flex_dock.js mouse gestures on dividers and panes).
// Shortcut grammar: modifiers in the canonical order Ctrl, Alt, Shift, Meta, then ONE key ("Ctrl+Shift+K", "Alt+L",
// "Ctrl+=", "F8") or ONE mouse gesture ("DblClick" on a divider, "Ctrl+MiddleClick" on a pane).
// Pure module: everything above createKeybindsEditor() runs in Node (tests + server validation).
import { PANEL_TITLES } from "./flex_tree.js";

export const KEYBIND_GROUPS = Object.freeze([["layout", "Layout & Docking"], ["nav", "Navigation & Panels"], ["hive", "Hive & App"]]);
/** Panels toggled by "Toggle panel 1-6" (Ctrl+Alt+1..6). */
export const PANEL_SLOTS = Object.freeze(["threads", "bees", "charts", "models", "metrics", "protocol"]); // v1.2.18: "projects" merged into "threads"

/**
 * kind: "key" = keyboard only | "divider" = divider mouse gesture only | "pane" = pane mouse gesture or keyboard
 *   (keyboard acts on the hovered / focused pane). dock: the flex_dock.js DOCK_ACTIONS name a gesture runs.
 * text: false = never fires while typing in a text field (Ctrl+Z stays text undo there).
 */
export const KEYBIND_ACTIONS = Object.freeze([
  { id: "divider.stepDown", group: "layout", label: "Divider double-click: step down / close", kind: "divider", dock: "stepDown" },
  { id: "divider.equalize", group: "layout", label: "Divider double-click: split evenly", kind: "divider", dock: "equalize" },
  { id: "layout.editor", group: "layout", label: "Toggle Visual Layout Editor", kind: "key" },
  { id: "layout.emergencyReset", group: "layout", label: "Emergency Layout Reset", kind: "key" },
  { id: "layout.dockPane", group: "layout", label: "Dock focused pane closed (middle-click closes the Browser)", kind: "pane", dock: "dockClosed" },
  { id: "layout.undo", group: "layout", label: "Undo layout change", kind: "key", text: false },
  { id: "layout.mirror", group: "layout", label: "Mirror layout (left ⇄ right)", kind: "key" },
  { id: "layout.lock", group: "layout", label: "Toggle lock layout", kind: "key" },
  { id: "nav.quickSearch", group: "nav", label: "Quick Search", kind: "key" },
  { id: "nav.cycleTabs", group: "nav", label: "Cycle tabs", kind: "key" },
  { id: "nav.cycleTabsBack", group: "nav", label: "Cycle tabs backwards", kind: "key" },
  ...PANEL_SLOTS.map((p, i) => ({ id: `nav.panel${i + 1}`, group: "nav", label: `Toggle panel ${i + 1} (${PANEL_TITLES[p] || p})`, kind: "key", panel: p })),
  { id: "nav.zoomIn", group: "nav", label: "Per-pane zoom in", kind: "key" },
  { id: "nav.zoomOut", group: "nav", label: "Per-pane zoom out", kind: "key" },
  { id: "nav.zoomReset", group: "nav", label: "Per-pane zoom reset", kind: "key" },
  { id: "nav.newThread", group: "nav", label: "New thread", kind: "key" },
  { id: "nav.settings", group: "nav", label: "Open Settings", kind: "key" },
  { id: "hive.startPause", group: "hive", label: "Start / Pause work", kind: "key" },
  { id: "hive.fullTilt", group: "hive", label: "Switch protocol: Full Tilt", kind: "key" },
  { id: "hive.normal", group: "hive", label: "Switch protocol: Normal", kind: "key" },
  { id: "hive.windDown", group: "hive", label: "Switch protocol: Wind Down", kind: "key" },
  { id: "hive.voice", group: "hive", label: "Toggle voice", kind: "key" },
  { id: "hive.fixGrammar", group: "hive", label: "Fix grammar in chat box", kind: "key" },
  { id: "hive.metrics", group: "hive", label: "Toggle system metrics", kind: "key" },
  { id: "studio.toggle", group: "hive", label: "Toggle Hive Studio for this project", kind: "key" }, // v2.6.0
  { id: "hive.quit", group: "hive", label: "Quit / Exit Hivemind Desktop", kind: "key" },
].map((a) => Object.freeze(a)));
export const ACTION_BY_ID = Object.freeze(Object.fromEntries(KEYBIND_ACTIONS.map((a) => [a.id, a])));

const DEFAULTS = [
  ["divider.stepDown", "DblClick"], ["layout.editor", "Alt+L"], ["layout.emergencyReset", "Ctrl+Alt+Shift+L"], ["layout.dockPane", "Ctrl+MiddleClick"],
  ["layout.undo", "Ctrl+Z"], ["nav.quickSearch", "Ctrl+K"], ["nav.cycleTabs", "Ctrl+Tab"], ["nav.cycleTabsBack", "Ctrl+Shift+Tab"],
  ...PANEL_SLOTS.map((_, i) => [`nav.panel${i + 1}`, `Ctrl+Alt+${i + 1}`]),
  ["nav.zoomIn", "Ctrl+="], ["nav.zoomOut", "Ctrl+-"], ["nav.zoomReset", "Ctrl+0"], ["nav.settings", "Ctrl+,"],
  ["hive.fixGrammar", "Alt+Shift+G"],
];
export const DEFAULT_KEYBINDS = Object.freeze(DEFAULTS.map(([action, shortcut]) => Object.freeze({ id: `def-${action}`, action, shortcut, enabled: true })));
export const defaultKeybinds = () => DEFAULT_KEYBINDS.map((r) => ({ ...r }));
export const MAX_KEYBINDS = 64;

export const MODIFIERS = Object.freeze(["Ctrl", "Alt", "Shift", "Meta"]);
export const GESTURES = Object.freeze(["DblClick", "MiddleClick"]);
const NAMED_KEYS = ["Tab", "Enter", "Space", "Backspace", "Delete", "Insert", "Home", "End", "PageUp", "PageDown", "Up", "Down", "Left", "Right", "Escape"];
const KEY_RE = new RegExp(`^(?:[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|${NAMED_KEYS.join("|")}|[=\\-,./;'\\[\\]\\\\\`])$`);
export const isGesture = (s) => typeof s === "string" && GESTURES.some((g) => s === g || s.endsWith(`+${g}`));

/** Canonical shortcut string, or throw a readable Error. "" stays "" (a row that is not recorded yet). */
export function normalizeShortcut(s) {
  if (s === "") return "";
  if (typeof s !== "string" || s.length > 40) throw new Error("shortcut must be text such as Ctrl+Shift+K");
  const parts = s.split("+");
  let key = parts.pop();
  if (key === "" && parts.length && parts[parts.length - 1] === "") { parts.pop(); key = "+"; } // "Ctrl++" (never produced, rejected below)
  const mods = new Set();
  for (const raw of parts) {
    const m = MODIFIERS.find((x) => x.toLowerCase() === raw.toLowerCase()) || (raw.toLowerCase() === "control" ? "Ctrl" : null);
    if (!m || mods.has(m)) throw new Error(`shortcut '${s.slice(0, 40)}': unknown or repeated modifier '${raw.slice(0, 12)}'`);
    mods.add(m);
  }
  const k = /^[a-z]$/.test(key) ? key.toUpperCase() : key;
  const gesture = GESTURES.includes(k);
  if (!gesture && !KEY_RE.test(k)) throw new Error(`shortcut '${s.slice(0, 40)}': unknown key '${String(k).slice(0, 12)}'`);
  const strong = mods.has("Ctrl") || mods.has("Alt") || mods.has("Meta");
  if (!gesture && !strong && !/^F\d+$/.test(k)) throw new Error(`shortcut '${s.slice(0, 40)}' needs Ctrl, Alt or Win (only F-keys work alone)`);
  return [...MODIFIERS.filter((m) => mods.has(m)), k].join("+");
}

/** Does `shortcut` suit the action? Divider actions take divider gestures, pane actions MiddleClick or a key. */
export function shortcutFitsAction(shortcut, actionId) {
  const a = ACTION_BY_ID[actionId];
  if (!a) return false;
  if (!shortcut) return true;
  if (a.kind === "divider") return isGesture(shortcut);
  if (a.kind === "pane") return !isGesture(shortcut) || shortcut.endsWith("MiddleClick");
  return !isGesture(shortcut);
}

const ROW_ID = /^[\w.-]{1,48}$/;
function normalizeRow(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error("each keybind must be an object");
  for (const k of Object.keys(r)) if (!["id", "action", "shortcut", "enabled"].includes(k)) throw new Error(`keybind: unknown field '${String(k).slice(0, 24)}'`);
  if (typeof r.id !== "string" || !ROW_ID.test(r.id)) throw new Error("keybind id must be 1-48 letters, digits, _ . or -");
  if (!ACTION_BY_ID[r.action]) throw new Error(`keybind: unknown action '${String(r.action).slice(0, 40)}'`);
  const shortcut = normalizeShortcut(r.shortcut ?? "");
  if (!shortcutFitsAction(shortcut, r.action)) throw new Error(`keybind: '${shortcut}' cannot trigger '${ACTION_BY_ID[r.action].label}'`);
  if ("enabled" in r && typeof r.enabled !== "boolean") throw new Error("keybind enabled must be true or false");
  return { id: r.id, action: r.action, shortcut, enabled: r.enabled !== false };
}
/** Strict (server): a clean array of rows, or throw. */
export function normalizeKeybinds(input) {
  if (!Array.isArray(input)) throw new Error("keybinds must be a list");
  if (input.length > MAX_KEYBINDS) throw new Error(`at most ${MAX_KEYBINDS} keybinds`);
  const seen = new Set();
  return input.map((r) => { const row = normalizeRow(r); if (seen.has(row.id)) throw new Error(`duplicate keybind id '${row.id}'`); seen.add(row.id); return row; });
}
/** Lenient load: missing / broken -> the defaults; broken rows are dropped one by one. */
export function migrateKeybinds(stored) {
  if (!Array.isArray(stored)) return defaultKeybinds();
  const out = []; const seen = new Set();
  for (const r of stored.slice(0, MAX_KEYBINDS)) { try { const row = normalizeRow(r); if (!seen.has(row.id)) { seen.add(row.id); out.push(row); } } catch { /* dropped */ } }
  return out;
}

/**
 * v1.2.31: default rows added after the first keybind release. An existing install (it already has a saved list) is
 * offered each one ONCE: added when its action has no row yet and its shortcut is free, then remembered in `seen` so a
 * user who deletes it keeps it deleted.
 */
export const LATER_DEFAULT_IDS = Object.freeze(["def-hive.fixGrammar"]);
export function addLaterDefaults(rows, seen) {
  const seenSet = new Set(Array.isArray(seen) ? seen.filter((x) => typeof x === "string") : []);
  const out = Array.isArray(rows) ? rows.slice() : [];
  for (const id of LATER_DEFAULT_IDS) {
    if (seenSet.has(id)) continue;
    seenSet.add(id);
    const def = DEFAULT_KEYBINDS.find((r) => r.id === id);
    if (!def || out.length >= MAX_KEYBINDS || out.some((r) => r.id === id || r.action === def.action)) continue;
    if (out.some((r) => r.enabled && r.shortcut === def.shortcut && scopeOf(r) === scopeOf(def))) continue; // never steal a shortcut
    out.push({ ...def });
  }
  return { rows: out, seen: [...seenSet] };
}

/** Where a shortcut fires: one key space for the keyboard, one per gesture target. */
const scopeOf = (row) => (isGesture(row.shortcut) ? (ACTION_BY_ID[row.action]?.kind === "divider" ? "divider" : "pane") : "key");
/** Ids of enabled rows that share a shortcut (in the same scope) with another enabled row. */
export function findConflicts(rows) {
  const by = new Map();
  for (const r of rows || []) if (r.enabled && r.shortcut && ACTION_BY_ID[r.action]) { const k = `${scopeOf(r)}|${r.shortcut}`; by.set(k, [...(by.get(k) || []), r.id]); }
  return new Set([...by.values()].filter((ids) => ids.length > 1).flat());
}
/** Live map: keys (shortcut -> action id) + divider / pane gestures (combo -> flex_dock action). First row wins. */
export function buildKeymap(rows) {
  const keys = new Map(); const divider = {}; const pane = {};
  for (const r of rows || []) {
    const a = ACTION_BY_ID[r.action];
    if (!a || !r.enabled || !r.shortcut) continue;
    if (isGesture(r.shortcut)) { const t = a.kind === "divider" ? divider : pane; if (!(r.shortcut in t) && a.dock) t[r.shortcut] = a.dock; }
    else if (!keys.has(r.shortcut)) keys.set(r.shortcut, r.action);
  }
  return { keys, divider, pane };
}
/** The shortcut currently bound to an action (first enabled row), for menu hints. */
export const shortcutFor = (rows, actionId) => (rows || []).find((r) => r.enabled && r.action === actionId && r.shortcut)?.shortcut || "";

const CODE_KEYS = {
  Equal: "=", Minus: "-", Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Backquote: "`",
  NumpadAdd: "=", NumpadSubtract: "-", NumpadEnter: "Enter", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
};
const MOD_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "OS", "Hyper", "Super", "CapsLock"]);
const modsOf = (e) => [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean);
/** The key named by a keyboard event (layout-independent via e.code), or null for a bare modifier. */
export function keyFromEvent(e) {
  if (!e || MOD_KEYS.has(e.key)) return null;
  const c = String(e.code || "");
  let m;
  if ((m = /^Key([A-Z])$/.exec(c))) return m[1];
  if ((m = /^(?:Digit|Numpad)([0-9])$/.exec(c))) return m[1];
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(c)) return c;
  if (CODE_KEYS[c]) return CODE_KEYS[c];
  if (NAMED_KEYS.includes(c)) return c;
  const k = String(e.key || "");
  if (k === " ") return "Space";
  if (/^[a-z0-9]$/i.test(k)) return k.toUpperCase();
  if (KEY_RE.test(k)) return k;
  return null;
}
/** "Ctrl+Shift+K" for a keydown, or null (bare modifier / unknown key). */
export function comboFromKeyEvent(e) {
  const k = keyFromEvent(e);
  return k ? [...modsOf(e), k].join("+") : null;
}
/** "Ctrl+DblClick" / "MiddleClick" for a mouse event. */
export const gestureFromEvent = (e, gesture) => [...modsOf(e), gesture].join("+");
/** Pill labels for a shortcut. */
export function shortcutParts(s) {
  if (!s) return [];
  return s.split("+").map((p) => ({ DblClick: "Double-click", MiddleClick: "Middle-click", Meta: "Win", Up: "↑", Down: "↓", Left: "←", Right: "→" }[p] || p));
}
export const prettyShortcut = (s) => shortcutParts(s).join("+");
/** True when the event's target is a text field (keyboard shortcuts without Ctrl / Alt / Win never fire there). */
export const isTypingTarget = (el) => Boolean(el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName || "") || el.isContentEditable));

/**
 * v1.2.3: AltGr safety. On Windows AltGr arrives as Ctrl+Alt, so French AltGr+3..6 (# { [ |), Polish AltGr+Shift+L (Ł)
 * or German AltGr+Q / E (@ €) would otherwise fire layout shortcuts and eat the character. True = never treat this
 * keydown as a shortcut: AltGraph is down, or it is Ctrl+Alt + a printable single character while typing in a field.
 */
export function isAltGrTyping(e, activeEl) {
  if (!e) return false;
  try { if (e.getModifierState?.("AltGraph")) return true; } catch { /* old engines */ }
  if (!(e.ctrlKey && e.altKey)) return false;
  const k = typeof e.key === "string" ? e.key : "";
  return [...k].length === 1 && k.trim() !== "" && isTypingTarget(activeEl);
}
let rowSeq = 0;
export const newRowId = () => `kb-${Date.now().toString(36)}${(rowSeq++).toString(36)}`.slice(0, 48);
export const GESTURE_PRESETS = Object.freeze({
  divider: ["DblClick", "Ctrl+DblClick", "Alt+DblClick", "Shift+DblClick", "MiddleClick", "Ctrl+MiddleClick"],
  pane: ["Ctrl+MiddleClick", "Alt+MiddleClick", "Shift+MiddleClick", "Ctrl+Shift+MiddleClick"],
});

// ------------------------------------------------------------------ Settings › Keybinds page (DOM)
const escH = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pillsHtml = (s) => (s ? shortcutParts(s).map((p) => `<kbd class="kb-pill">${escH(p)}</kbd>`).join('<span class="kb-plus">+</span>') : '<span class="kb-none">Record Keybind</span>');

/** True while a recorder is listening (app.js must not run shortcuts then). */
export const recorder = { active: false };

/**
 * Discord-style Keybinds page inside `c`. getRows() -> current rows; setRows(rows) persists + applies them live.
 */
export function createKeybindsEditor(c, { getRows, setRows, toast = () => {} }) {
  let rows = getRows().map((r) => ({ ...r }));
  let stopRec = null;
  const commit = () => { setRows(rows.map((r) => ({ ...r }))); };
  const optionsHtml = (sel) => KEYBIND_GROUPS.map(([g, gl]) => `<optgroup label="${escH(gl)}">${KEYBIND_ACTIONS.filter((a) => a.group === g).map((a) => `<option value="${a.id}" ${a.id === sel ? "selected" : ""}>${escH(a.label)}</option>`).join("")}</optgroup>`).join("");
  function render() {
    const conflicts = findConflicts(rows);
    c.innerHTML = `<div class="set-sec"><h3>Keybinds</h3><p class="desc">Every shortcut and mouse gesture in Hivemind Desktop. Pick an action, click <b>Record Keybind</b> and press the keys (or double-click / middle-click the recorder for a mouse gesture). Esc cancels recording. Changes apply immediately.</p>
      <div class="kb-top"><button type="button" class="btn sm primary" data-kbadd>+ Add a Keybind</button><span class="kb-count muted">${rows.length} keybind${rows.length === 1 ? "" : "s"}${conflicts.size ? ` · <b class="kb-conf-n">${conflicts.size} in conflict</b>` : ""}</span><button type="button" class="btn sm" data-kbreset>Reset All Keybinds</button></div>
      <div class="kb-list">${rows.map((r) => {
    const a = ACTION_BY_ID[r.action]; const gest = a && a.kind !== "key";
    return `<div class="kb-row${r.enabled ? "" : " off"}${conflicts.has(r.id) ? " conflict" : ""}" data-kbid="${escH(r.id)}">
          <label class="kb-col kb-act"><span class="kb-cap">Action</span><select data-kbaction>${optionsHtml(r.action)}</select></label>
          <div class="kb-col kb-key"><span class="kb-cap">Keybind${conflicts.has(r.id) ? ' <span class="kb-warn" title="Another enabled keybind uses the same shortcut — only the first one fires">⚠ Conflict</span>' : ""}</span>
            <div class="kb-keyrow"><button type="button" class="kb-rec" data-kbrec title="${gest ? "Click, then press keys — or double-click / middle-click here for a mouse gesture" : "Click, then press the key combination"}">${pillsHtml(r.shortcut)}</button>${gest ? `<select class="kb-preset" data-kbpreset title="Mouse gesture presets"><option value="">Gesture…</option>${GESTURE_PRESETS[a.kind === "divider" ? "divider" : "pane"].map((g) => `<option value="${g}">${escH(prettyShortcut(g))}</option>`).join("")}</select>` : ""}</div></div>
          <input type="checkbox" class="sw" data-kbon ${r.enabled ? "checked" : ""} aria-label="Enable this keybind" title="Enable / disable">
          <button type="button" class="kb-del" data-kbdel aria-label="Delete keybind" title="Delete">×</button></div>`;
  }).join("") || '<p class="desc">No keybinds — add one, or reset to the defaults.</p>'}</div></div>`;
    c.querySelector("[data-kbadd]").onclick = () => {
      if (rows.length >= MAX_KEYBINDS) { toast(`At most ${MAX_KEYBINDS} keybinds`, { error: true }); return; }
      const row = { id: newRowId(), action: "nav.quickSearch", shortcut: "", enabled: true };
      rows.push(row); commit(); render();
      c.querySelector(`[data-kbid="${row.id}"] [data-kbaction]`)?.focus();
    };
    c.querySelector("[data-kbreset]").onclick = () => { rows = defaultKeybinds(); commit(); render(); toast("Keybinds reset to the defaults", { ms: 1600 }); };
    c.querySelectorAll(".kb-row").forEach((el) => {
      const row = rows.find((r) => r.id === el.dataset.kbid); if (!row) return;
      el.querySelector("[data-kbaction]").onchange = (e) => { row.action = e.target.value; if (!shortcutFitsAction(row.shortcut, row.action)) row.shortcut = ""; commit(); render(); };
      el.querySelector("[data-kbon]").onchange = (e) => { row.enabled = e.target.checked; commit(); render(); };
      el.querySelector("[data-kbdel]").onclick = () => { rows = rows.filter((r) => r !== row); commit(); render(); };
      const preset = el.querySelector("[data-kbpreset]");
      if (preset) preset.onchange = () => { if (preset.value) set(row, preset.value); };
      const rec = el.querySelector("[data-kbrec]");
      rec.onclick = () => { if (!stopRec) startRecording(row, rec); }; // while recording, clicks belong to the gesture
    });
  }
  function set(row, shortcut) {
    let s;
    try { s = normalizeShortcut(shortcut); } catch (e) { toast(e.message, { error: true }); return false; }
    if (!shortcutFitsAction(s, row.action)) { toast(`${prettyShortcut(s)} cannot trigger '${ACTION_BY_ID[row.action].label}'`, { error: true }); return false; }
    row.shortcut = s; commit(); render(); return true;
  }
  function startRecording(row, btn) {
    recorder.active = true;
    btn.classList.add("recording"); btn.innerHTML = '<span class="kb-none">Press keys… (Esc cancels)</span>';
    const gest = ACTION_BY_ID[row.action]?.kind !== "key";
    const key = (e) => {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation?.();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { stop(); render(); return; }
      const combo = comboFromKeyEvent(e);
      if (!combo) { const m = modsOf(e); btn.innerHTML = m.length ? `${m.map((x) => `<kbd class="kb-pill">${escH(x === "Meta" ? "Win" : x)}</kbd>`).join('<span class="kb-plus">+</span>')}<span class="kb-plus">+</span><span class="kb-none">…</span>` : '<span class="kb-none">Press keys… (Esc cancels)</span>'; return; }
      stop(); if (!set(row, combo)) render();
    };
    const dbl = (e) => { if (!gest) return; e.preventDefault(); stop(); if (!set(row, gestureFromEvent(e, "DblClick"))) render(); };
    const aux = (e) => { if (!gest || e.button !== 1) return; e.preventDefault(); stop(); if (!set(row, gestureFromEvent(e, "MiddleClick"))) render(); };
    const away = (e) => { if (!btn.contains(e.target)) { stop(); render(); } };
    window.addEventListener("keydown", key, true);
    btn.addEventListener("dblclick", dbl); btn.addEventListener("pointerdown", aux);
    setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
    const stop = () => {
      window.removeEventListener("keydown", key, true); btn.removeEventListener("dblclick", dbl); btn.removeEventListener("pointerdown", aux);
      document.removeEventListener("pointerdown", away, true);
      recorder.active = false; stopRec = null; btn.classList.remove("recording");
    };
    stopRec = () => { stop(); render(); };
  }
  render();
  return { render, destroy: () => stopRec?.() };
}
