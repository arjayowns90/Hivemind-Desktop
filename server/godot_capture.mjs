// v2.9.1 (docs/DESIGN_RULES.md MTH-06, WRK-23): what the server checks in a Godot project before it films it.
//
//  - scanWindowCalls(): code that moves the window or makes it fullscreen would put the hidden capture on the user's screen.
//  - pickProofScene(): which scene is filmed. A boot, title or menu scene proves nothing about the game.
//  - Reads files only: it starts nothing and writes nothing. It blocks the known ways to a fullscreen window; a plugin, a
//    compiled script or a call made by name at run time stays out of its sight.
import fs from "node:fs";
import path from "node:path";

/** Set by the server for every capture launch, so a game can keep its window settings to itself. A contract cannot set it. */
export const CAPTURE_ENV = Object.freeze({ HIVEMIND_CAPTURE: "1" });
export const CAPTURE_GUARD_LINE = 'if OS.has_environment("HIVEMIND_CAPTURE"): return';
const CAPTURE_GUARD_LINE_CS = 'if (OS.HasEnvironment("HIVEMIND_CAPTURE")) return;';

const MAX_ENTRIES = 200_000;
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
const MAX_HITS = 20;
const SKIP_DIRS = new Set([".godot", ".git", ".import", ".mono", "node_modules"]);
const slash = (p) => String(p ?? "").replace(/\\/g, "/");

// ------------------------------------------------------------------------------------------------ switches

const WINDOW_SWITCHES = new Set(["--fullscreen", "--maximized", "--always-on-top"]);
const WINDOW_SHORT = new Set(["-f", "-m", "-t"]);
/** The first switch that would show the capture window to the user, or null. */
export const visibleWindowSwitch = (args) => (Array.isArray(args) ? args : []).find((a) => { const w = String(a).trim(); return WINDOW_SHORT.has(w) || WINDOW_SWITCHES.has(w.toLowerCase().replace(/[=:].*$/, "")); }) ?? null;
/** Does this command start Godot, directly or as an argument of another program? */
export const startsGodot = (words) => (Array.isArray(words) ? words : []).some((w) => /^godot[^/\\]*$/i.test(path.win32.basename(String(w ?? "").trim())));

// ------------------------------------------------------------------------------------------------ files

/** Every file below a Godot project that passes want(name). Links are followed once, so linked addons are seen too. */
function walk(root, want) {
  const files = []; const seen = new Set(); const todo = [""]; let entries = 0; let problem = null;
  while (todo.length && !problem) {
    const rel = todo.pop(); let ents;
    try { const real = fs.realpathSync.native(path.join(root, rel)); if (seen.has(real)) continue; seen.add(real); ents = fs.readdirSync(real, { withFileTypes: true }); } catch { problem = rel || "."; break; }
    for (const e of ents.sort((a, b) => (a.name < b.name ? 1 : -1))) {
      if (++entries > MAX_ENTRIES) { problem = `more than ${MAX_ENTRIES} files`; break; }
      const r = rel ? `${rel}/${e.name}` : e.name; let dir = e.isDirectory(); let file = e.isFile();
      if (e.isSymbolicLink()) { try { const st = fs.statSync(path.join(root, r)); dir = st.isDirectory(); file = st.isFile(); } catch { continue; } }
      if (dir) { if (!SKIP_DIRS.has(e.name.toLowerCase())) todo.push(r); } else if (file && want(e.name)) files.push(r);
    }
  }
  return { files: files.sort(), problem };
}

/**
 * The lines of a script twice: `text` without comments, `code` without comments and without what is inside quotes.
 * One pass over the characters, so a slow pattern cannot exist here.
 */
function splitSource(src, cs) {
  const s = src.replace(/\r\n?/g, "\n"); let text = ""; let code = ""; let i = 0;
  const put = (t, c = t) => { text += t; code += c; };
  const blank = (t) => t.replace(/[^\n]/g, " ");
  while (i < s.length) {
    const c = s[i];
    if (cs ? s.startsWith("//", i) : c === "#") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (cs && s.startsWith("/*", i)) { const end = s.indexOf("*/", i + 2); const to = end < 0 ? s.length : end + 2; put(blank(s.slice(i, to))); i = to; continue; }
    if (c === '"' || c === "'") {
      const triple = s.startsWith(c.repeat(3), i); const q = triple ? c.repeat(3) : c; const raw = cs ? /(?:@|\$@|@\$)$/.test(s.slice(Math.max(0, i - 2), i)) : s[i - 1] === "r" && !/\w/.test(s[i - 2] || "");
      let j = i + q.length;
      while (j < s.length && !s.startsWith(q, j)) { if (!triple && !raw && s[j] === "\n") break; j += s[j] === "\\" && !(raw && cs) ? 2 : 1; }
      const to = Math.min(s.length, s.startsWith(q, j) ? j + q.length : j); const body = s.slice(i, to);
      put(body, body.length >= 2 * q.length ? q + blank(body.slice(q.length, -q.length)) + q : blank(body)); i = to; continue;
    }
    put(c); i++;
  }
  return { text: text.split("\n"), code: code.split("\n") };
}

// ------------------------------------------------------------------------------------------------ window calls

/** A project's own function of that name is no call. */
const DEFINED = /\b(?:func|void)\s+$/;
const DIRECT = { gd: /\bwindow_set_(?:mode|position|current_screen)\b/g, cs: /\bWindowSet(?:Mode|Position|CurrentScreen)\b/g };
const QUOTED = /["'](?:window_set_(?:mode|position|current_screen)|WindowSet(?:Mode|Position|CurrentScreen))["']/;
/** Expressions that are the game window. */
const WINDOW = { gd: String.raw`(?:get_window\(\s*\)|get_tree\(\s*\)\s*\.\s*(?:root|get_root\(\s*\)))`, cs: String.raw`(?:GetWindow\(\s*\)|GetTree\(\s*\)\s*\.\s*Root)` };
const SET = String.raw`\s*[-+*/|&]?=(?!=)`;
const compile = (lang, names) => {
  const own = [WINDOW[lang], ...names.map((n) => String.raw`(?<![\w.])(?:self\s*\.\s*|this\s*\.\s*)?${n}`)].join("|");
  const byName = new RegExp(String.raw`(?:${own})\s*\.\s*[Ss]et(?:_deferred|Deferred)?\(\s*["'](?:mode|position|current_screen)["']`); // the property's name is a text here
  const code = lang === "gd"
    ? [new RegExp(String.raw`(?:${own})\s*\.\s*(?:(?:mode|current_screen|position(?:\s*\.\s*[xy])?)${SET}|(?:set_mode|set_position|set_current_screen|move_to_center)\b)`),
      new RegExp(String.raw`\.\s*(?:mode${SET}.*\b(?:Window\s*\.\s*MODE_|WINDOW_MODE_)|current_screen${SET})`), new RegExp(String.raw`\bOS\s*\.\s*(?:window_(?:fullscreen|maximized|position)|current_screen)${SET}`)]
    : [new RegExp(String.raw`(?:${own})\s*\??\.\s*(?:(?:Mode|CurrentScreen|Position(?:\s*\.\s*[XY])?)${SET}|MoveToCenter\b)`), new RegExp(String.raw`\.\s*(?:Mode${SET}.*\bWindow\s*\.\s*ModeEnum\b|CurrentScreen${SET})`)];
  return { code, byName };
};
/** Names a script gives to the game window: `var w := get_window()`, `win: Window`, `Window win`. */
function windowNames(code, lang) {
  const out = new Set(); const from = new RegExp(String.raw`\b(\w+)\s*(?::\s*\w*\s*)?=\s*${WINDOW[lang]}\s*;?\s*$`); const typed = lang === "gd" ? /\b(\w+)\s*:\s*Window\b/g : /\bWindow\s+(\w+)/g;
  for (const l of code) { const m = from.exec(l); if (m) out.add(m[1]); for (const t of l.matchAll(typed)) out.add(t[1]); }
  return [...out].filter((n) => /^[A-Za-z_]\w*$/.test(n)).slice(0, 50);
}

const ATOM = {
  gd: /^OS\s*\.\s*(?:has_environment\(\s*["']HIVEMIND_CAPTURE["']\s*\)|get_environment\(\s*["']HIVEMIND_CAPTURE["']\s*\)(?:\s*(?:!=\s*(?:""|'')|==\s*["']1["']))?|has_feature\(\s*["']movie["']\s*\))$/,
  cs: /^(?:OS\s*\.\s*(?:HasEnvironment\(\s*"HIVEMIND_CAPTURE"\s*\)|GetEnvironment\(\s*"HIVEMIND_CAPTURE"\s*\)\s*(?:!=\s*""|==\s*"1")|HasFeature\(\s*"movie"\s*\))|(?:System\s*\.\s*)?Environment\s*\.\s*GetEnvironmentVariable\(\s*"HIVEMIND_CAPTURE"\s*\)\s*(?:!=\s*null|==\s*"1"))$/,
};
/** Is this condition surely true during a capture? Only plain "or" lists count; anything cleverer is a no. */
function capturing(condition, lang) {
  let c = condition.trim(); const wrapped = (t) => { if (!/^\(.*\)$/.test(t)) return false; let d = 0; for (let i = 0; i < t.length; i++) { if (t[i] === "(") d++; else if (t[i] === ")" && --d === 0 && i < t.length - 1) return false; } return d === 0; };
  while (wrapped(c)) c = c.slice(1, -1).trim();
  if (/\b(?:and|not|if|else)\b|&&|\?|!(?!=)/.test(c)) return false;
  return c.split(/\s+or\s+|\|\|/).some((p) => ATOM[lang].test(p.trim()));
}
const indentOf = (l) => /^[\t ]*/.exec(l)[0].length;
/** GDScript: does an early return for the capture stand before line `at`, in a block that also holds that line? */
function guardedGd({ text, code }, at) {
  let floor = code[at].trim() ? indentOf(code[at]) : 0;
  for (let i = at - 1; i >= 0; i--) {
    if (!code[i].trim()) continue;
    const ind = indentOf(code[i]); if (ind > floor) continue;
    floor = ind;
    const m = /^\s*if\b(.*)$/.exec(text[i]); if (!m) { if (/^\s*(?:static\s+)?func\b/.test(code[i])) return false; continue; }
    const one = /^(.*):\s*return\b[^:]*$/.exec(m[1]);
    if (one) { if (capturing(one[1], "gd")) return true; continue; }
    const head = /^(.*):\s*$/.exec(m[1]); if (!head || !capturing(head[1], "gd")) continue;
    let body = null;
    for (let k = i + 1; k < at; k++) { if (!code[k].trim()) continue; const d = indentOf(code[k]); if (d <= ind) break; body ??= d; if (d === body && /^\s*return\b/.test(code[k])) { let end = k + 1; while (end < at && (!code[end].trim() || indentOf(code[end]) > ind)) end++; if (end < at || indentOf(code[at]) <= ind) return true; break; } }
  }
  return false;
}
/** C#: the same with braces. pos = place of the call in the joined source. */
function guardedCs(text, code, pos) {
  const close = (open, a, b) => { let d = 0; for (let i = open; i < code.length; i++) { if (code[i] === a) d++; else if (code[i] === b && --d === 0) return i; } return -1; };
  for (const m of code.slice(0, pos).matchAll(/\bif\s*\(/g)) {
    if (!/[{};]\s*$/.test(code.slice(0, m.index))) continue; // an else branch or the body of another if
    const open = m.index + m[0].length - 1; const shut = close(open, "(", ")"); if (shut < 0 || shut >= pos || !capturing(text.slice(open + 1, shut), "cs")) continue;
    const rest = /^\s*(?:return\b[^;{}]*;|\{(?:[^{}]*;)?\s*return\b[^;{}]*;\s*\})/.exec(code.slice(shut + 1)); if (!rest) continue;
    let d = 0; let i = shut + 1 + rest[0].length; if (i > pos) continue;
    for (; i < pos && d >= 0; i++) { if (code[i] === "{") d++; else if (code[i] === "}") d--; }
    if (d >= 0) return true;
  }
  return false;
}

/** Window calls of one script that can run during a capture: [{ line, call }]. */
export function windowCallsIn(source, { cs = false } = {}) {
  const lang = cs ? "cs" : "gd"; const src = splitSource(source, cs); const rules = compile(lang, windowNames(src.code, lang)); const out = [];
  const starts = []; if (cs) { let n = 0; for (const l of src.code) { starts.push(n); n += l.length + 1; } }
  const joined = cs ? { text: src.text.join("\n"), code: src.code.join("\n") } : null;
  src.code.forEach((l, i) => {
    let col = -1;
    for (const m of l.matchAll(DIRECT[lang])) if (!DEFINED.test(l.slice(0, m.index))) { col = m.index; break; }
    if (col < 0) for (const re of rules.code) { const m = re.exec(l); if (m) { col = m.index; break; } }
    if (col < 0) col = (QUOTED.exec(src.text[i]) || rules.byName.exec(src.text[i]))?.index ?? -1;
    if (col < 0) return;
    if (cs ? !guardedCs(joined.text, joined.code, starts[i] + col) : !guardedGd(src, i)) out.push({ line: i + 1, call: src.text[i].trim().slice(0, 120) });
  });
  return out;
}

/** Read effective display/window/size/mode from project.godot + override.cfg (2=maximized, 3=fullscreen, 4=exclusive). */
function projectWindowModeHit(projectDir) {
  let effective = null;
  for (const f of ["project.godot", "override.cfg"]) {
    let text = "";
    try { text = fs.readFileSync(path.join(projectDir, f), "utf8"); } catch { continue; }
    let section = "";
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const s = /^\s*\[([^\]]+)\]/.exec(lines[i]);
      if (s) { section = s[1].trim(); continue; }
      const m = section === "display" ? /^\s*window\/size\/mode(\.windows)?\s*=\s*(\d+)\s*$/.exec(lines[i]) : null;
      if (m && (m[1] || process.platform !== "win32" || !effective?.win)) {
        effective = { file: f, line: i + 1, mode: Number(m[2]), call: lines[i].trim(), win: Boolean(m[1]) };
      }
    }
  }
  return effective && effective.mode >= 2 ? { file: effective.file, line: effective.line, call: effective.call } : null;
}

/**
 * Look through every .gd and .cs file of a project, addons included, for code that changes the window's mode, position or screen,
 * plus project.godot / override.cfg display/window/size/mode (which Godot 4.8 applies even when --windowed is passed).
 * -> { ok: true } | { ok: false, reason: "fullscreen_risk" | "scan_incomplete", detail, hits: [{ file, line, call }] }
 */
export function scanWindowCalls(projectDir) {
  const { files, problem } = walk(projectDir, (n) => /\.(?:gd|cs)$/i.test(n));
  const stop = (what) => ({ ok: false, reason: "scan_incomplete", detail: `the project's scripts could not all be checked for fullscreen code (${what}), so nothing was started`, hits: [] });
  if (problem) return stop(problem);
  const hits = [];
  const cfgHit = projectWindowModeHit(projectDir);
  if (cfgHit) hits.push(cfgHit);
  for (const file of files) {
    let src; try { const abs = path.join(projectDir, file); if (fs.statSync(abs).size > MAX_SCRIPT_BYTES) return stop(file); src = fs.readFileSync(abs, "utf8"); } catch { return stop(file); }
    if (hits.length < MAX_HITS) hits.push(...windowCallsIn(src, { cs: /\.cs$/i.test(file) }).map((h) => ({ file, ...h })));
  }
  if (!hits.length) return { ok: true, reason: null, detail: null, hits };
  const scriptHit = hits.find((h) => /\.(?:gd|cs)$/i.test(h.file));
  const fixHint = scriptHit
    ? `Put this line at the start of that function: ${/\.cs$/i.test(scriptHit.file) ? CAPTURE_GUARD_LINE_CS : CAPTURE_GUARD_LINE}`
    : "Set [display] window/size/mode=0 in project.godot (Godot ignores --windowed when mode is fullscreen/maximized) and apply fullscreen only at runtime after checking HIVEMIND_CAPTURE.";
  return { ok: false, reason: "fullscreen_risk", detail: `${hits.slice(0, 3).map((h) => `${h.file}:${h.line}`).join(", ")}${hits.length > 3 ? ` and ${hits.length - 3} more` : ""} can show the game window on your screen, so nothing was started. ${fixHint}`, hits: hits.slice(0, MAX_HITS) };
}

// ------------------------------------------------------------------------------------------------ the scene

const words = (rel) => path.posix.basename(slash(rel)).replace(/\.[^.]+$/, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).map((w) => w.replace(/\d+$/, "")).filter(Boolean);
const MENU = new Set(["menu", "mainmenu", "title", "titlescreen", "splash", "logo", "logos", "credits", "settings", "options"]);
const START = new Set(["boot", "bootstrap", "startup", "launcher", "loading", "loader", "intro", "lobby"]);
const PLAY = new Set(["fight", "battle", "arena", "level", "stage", "combat", "gameplay"]);
const any = (rel, set) => words(rel).some((w) => set.has(w));
/** Is this a scene before the game (boot, title, menu ...)? Judged by its name only, so a game built from Control nodes is fine. */
export const isMenuLike = (rel) => any(rel, MENU) || (any(rel, START) && !any(rel, PLAY));
/** "proof.tscn", "CaptureScene.tscn", "hero_proof.tscn", but never "capture_point.tscn". */
const isProofScene = (rel) => /^(?:proof|capture)(?:_(?:scene|stage|shot|run))?$|_(?:proof|capture)(?:_scene)?$/.test(words(rel).join("_"));
const NOT_THE_GAME = /(?:^|\/)(?:addons|tests?|art_source|source_art|references|concepts|mockups)\//i;

function mainSceneOf(projectDir) {
  let found = null;
  for (const f of ["project.godot", "override.cfg"]) {
    let text = ""; try { text = fs.readFileSync(path.join(projectDir, f), "utf8"); } catch { continue; }
    let section = "";
    for (const line of text.split(/\r?\n/)) { const s = /^\s*\[([^\]]+)\]/.exec(line); if (s) { section = s[1].trim(); continue; } const m = section === "application" ? /^\s*run\/main_scene\s*=\s*"([^"]*)"/.exec(line) : null; if (m) found = m[1].trim() || null; }
  }
  return found;
}
/** The first line of a scene file names its uid. */
function uidOf(abs) { let fd; try { fd = fs.openSync(abs, "r"); const b = Buffer.alloc(1024); const n = fs.readSync(fd, b, 0, b.length, 0); return /^\uFEFF?\s*\[gd_scene[^\]\n]*\buid="(uid:\/\/[^"]+)"/.exec(b.toString("utf8", 0, n))?.[1] || null; } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); } }

/**
 * Which scene does a proof film? Asked by the audit (the user sees the pick before they approve) and again by the capture.
 * Order: the approved scene, a scene named proof or capture, a main scene that is no menu, the one fight / arena / level scene.
 * scene: null means "the project's own main scene". A project without a main scene behaves as before.
 * -> { ok, scene, source: "approved" | "named" | "main" | "match" | "none" | null, mainScene, reason, detail, candidates }
 */
export function pickProofScene(projectDir, { approved = null } = {}) {
  const base = { ok: true, scene: null, source: null, mainScene: null, reason: null, detail: null, candidates: [] };
  if (approved) return { ...base, scene: approved, source: "approved" };
  const main = mainSceneOf(projectDir); const scenes = walk(projectDir, (n) => /\.tscn$/i.test(n)).files.filter((f) => !NOT_THE_GAME.test(f)).sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
  const named = scenes.find((f) => isProofScene(f));
  if (named) return { ...base, scene: named, source: "named", mainScene: main };
  if (!main) return { ...base, source: "none" };
  const mainScene = main.startsWith("uid://") ? scenes.find((f) => uidOf(path.join(projectDir, f)) === main) || main : main.replace(/^res:\/\//, "");
  if (mainScene.startsWith("uid://") || !isMenuLike(mainScene)) return { ...base, source: "main", mainScene };
  const candidates = scenes.filter((f) => any(f, PLAY) && !isMenuLike(f));
  if (candidates.length === 1) return { ...base, scene: candidates[0], source: "match", mainScene, candidates };
  return { ...base, ok: false, mainScene, candidates: candidates.slice(0, 8), reason: "proof_scene_needed", detail: `the game starts with ${mainScene}, which looks like a menu, so a picture of it proves nothing. Add a scene that plays by itself and call it proof.tscn, or name one in the contract${candidates.length ? ` (for example ${candidates.slice(0, 3).join(", ")})` : ""}` };
}
