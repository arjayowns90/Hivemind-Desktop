// 1-click CLI chat import: read-only scanners for Claude Code, Codex CLI and Antigravity session logs.
// Zero external dependencies; the home folder is injectable so tests run against mocked session files only.
// Nothing here ever writes to a CLI's own files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const IMPORT_SOURCES = Object.freeze(["claude", "codex", "antigravity"]);
export const SOURCE_LABEL = Object.freeze({ claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" });
export const CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FILE_MAX = 32 * 1024 * 1024;
const MSG_MAX = 200_000;
const MAX_MESSAGES = 2000;

export const importedKey = (source, id) => `${source}:${id}`;

export function importRoots(homeDir = os.homedir()) {
  return {
    claude: path.join(homeDir, ".claude", "projects"),
    codex: path.join(homeDir, ".codex", "sessions"),
    antigravity: path.join(homeDir, ".gemini", "antigravity", "brain"),
  };
}

const PATH_MAX = 1024;
/**
 * v1.2.3: validate one custom chat folder (picked on the installer's "Import Chats" page or in Settings). Returns the
 * cleaned absolute path, "" for empty, or null when unusable (relative, too long, control characters, UNC device path).
 */
export function cleanImportDir(v) {
  if (v == null) return "";
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return "";
  if (t.length > PATH_MAX || /[\x00-\x1f<>"|?*]/.test(t.replace(/^[A-Za-z]:/, "")) || /^\\\\[?.]\\/.test(t)) return null;
  if (!path.isAbsolute(t) && !path.win32.isAbsolute(t)) return null;
  return path.normalize(t);
}

/** Per-source list of folders to scan: the CLI's default folder plus any custom folder (deduped, case-insensitive). */
export function importRootLists(homeDir = os.homedir(), extraDirs = {}) {
  const base = importRoots(homeDir);
  const out = {};
  for (const s of IMPORT_SOURCES) {
    const list = [base[s]];
    const extra = cleanImportDir(extraDirs?.[s]);
    if (extra && !list.some((d) => path.resolve(d).toLowerCase() === path.resolve(extra).toLowerCase())) list.push(extra);
    out[s] = list;
  }
  return out;
}

const safeStat = (p) => { try { return fs.statSync(p); } catch { return null; } };
const listDir = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };

function readLines(file) {
  const st = safeStat(file);
  if (!st?.isFile() || st.size > FILE_MAX) return [];
  let text; try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  return parseLines(text);
}

/** v1.2.3: async twin of readLines (fs.promises, so a big session log never blocks the event loop while loading). */
async function readLinesAsync(file, readFile = (f) => fs.promises.readFile(f, "utf8")) {
  let st; try { st = await fs.promises.stat(file); } catch { return []; }
  if (!st.isFile() || st.size > FILE_MAX) return [];
  let text; try { text = await readFile(file); } catch { return []; }
  return parseLines(String(text));
}

function parseLines(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const j = JSON.parse(line); if (j && typeof j === "object") out.push(j); } catch { /* skip torn / partial line */ }
  }
  return out;
}

/** Plain text of a message content value: string, or an array of { type: "text" | "input_text" | "output_text", text }. */
export function contentText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (typeof b === "string") return b;
      if (!b || typeof b !== "object") return "";
      if (["text", "input_text", "output_text"].includes(b.type) && typeof b.text === "string") return b.text;
      if (!b.type && typeof b.text === "string") return b.text;
      return "";
    }).filter(Boolean).join("\n");
  }
  if (c && typeof c === "object" && typeof c.text === "string") return c.text;
  return "";
}

const tsOf = (v) => { const n = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v || ""); return Number.isFinite(n) && n > 0 ? n : null; };
const SYSTEMISH = /^\s*<(?:environment_context|user_instructions|command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder|user-prompt-submit-hook)[\s>]|^\s*# AGENTS\.md instructions|^Caveat: The messages below were generated/;
const titleOf = (msgs) => {
  const first = msgs.find((m) => m.role === "user");
  const t = String(first?.text || "").replace(/\s+/g, " ").trim();
  return t.length > 80 ? `${t.slice(0, 79)}…` : (t || "Untitled chat");
};
const push = (msgs, role, text, at) => {
  const t = String(text || "").trim();
  if (!t || (role === "user" && SYSTEMISH.test(t))) return;
  if (msgs.length >= MAX_MESSAGES) return;
  msgs.push({ role, text: t.length > MSG_MAX ? `${t.slice(0, MSG_MAX)}\n…[truncated]` : t, at: at || null });
};

// ---------------------------------------------------------------- per-source parsers

/** Claude Code: <home>/.claude/projects/<slug>/<sessionId>.jsonl */
export function parseClaudeSession(lines, fileStem) {
  const msgs = []; let id = null; let cwd = null; let last = null;
  for (const j of lines) {
    if (typeof j.sessionId === "string" && !id) id = j.sessionId;
    if (typeof j.cwd === "string" && !cwd) cwd = j.cwd;
    const at = tsOf(j.timestamp); if (at) last = at;
    if ((j.type !== "user" && j.type !== "assistant") || j.isMeta || j.isSidechain) continue;
    const c = j.message?.content;
    if (j.type === "user" && Array.isArray(c) && c.every((b) => b?.type === "tool_result")) continue;
    push(msgs, j.type, contentText(c), at);
  }
  // Merge consecutive assistant fragments (Claude Code writes one line per content block).
  const merged = [];
  for (const m of msgs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === "assistant" && m.role === "assistant") prev.text += `\n\n${m.text}`; else merged.push({ ...m });
  }
  const sid = CHAT_ID_RE.test(String(id || "")) ? id : fileStem;
  return { id: sid, projectPath: cwd, messages: merged, lastAt: last, resumeSessionId: sid };
}

/** Codex CLI: <home>/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (session_meta + response_item / event_msg). */
export function parseCodexSession(lines, fileStem) {
  const items = []; const events = []; let id = null; let cwd = null; let last = null;
  for (const j of lines) {
    const at = tsOf(j.timestamp); if (at) last = at;
    const p = j.payload && typeof j.payload === "object" ? j.payload : j;
    if (j.type === "session_meta") { if (typeof p.id === "string") id = p.id; if (typeof p.cwd === "string") cwd = p.cwd; continue; }
    if (j.type === "response_item" && p.type === "message" && (p.role === "user" || p.role === "assistant")) push(items, p.role, contentText(p.content), at);
    else if (j.type === "event_msg" && p.type === "user_message") push(events, "user", p.message, at);
    else if (j.type === "event_msg" && p.type === "agent_message") push(events, "assistant", p.message, at);
    else if (!j.type && (p.role === "user" || p.role === "assistant") && p.content) push(items, p.role, contentText(p.content), at); // older rollouts
  }
  const messages = items.length ? items : events;
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(fileStem);
  const sid = CHAT_ID_RE.test(String(id || "")) ? id : (m ? m[1] : fileStem);
  return { id: sid, projectPath: cwd, messages, lastAt: last, resumeSessionId: sid };
}

/** Antigravity: <home>/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl */
export function parseAntigravityTranscript(lines, folderId) {
  const msgs = []; let last = null; let cwd = null;
  for (const j of lines) {
    const at = tsOf(j.timestamp ?? j.time ?? j.createdAt); if (at) last = at;
    if (typeof j.cwd === "string" && !cwd) cwd = j.cwd;
    const m = j.message && typeof j.message === "object" ? j.message : j;
    let role = String(m.role || j.role || j.type || j.source || "").toLowerCase();
    if (["model", "agent", "assistant", "planner", "bot"].includes(role)) role = "assistant";
    else if (["user", "human", "user_input"].includes(role)) role = "user";
    else continue;
    const text = contentText(m.content ?? m.text ?? m.parts ?? j.content ?? j.text);
    push(msgs, role, text, at);
  }
  return { id: folderId, projectPath: cwd, messages: msgs, lastAt: last, resumeSessionId: null };
}

// ---------------------------------------------------------------- file discovery

function claudeFiles(root) {
  const out = [];
  for (const proj of listDir(root)) {
    if (!proj.isDirectory()) continue;
    for (const f of listDir(path.join(root, proj.name))) {
      if (f.isFile() && f.name.endsWith(".jsonl")) out.push({ source: "claude", file: path.join(root, proj.name, f.name), stem: f.name.slice(0, -6) });
    }
  }
  return out;
}
function codexFiles(root) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 5) return;
    for (const e of listDir(d)) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) out.push({ source: "codex", file: p, stem: e.name.slice(0, -6) });
    }
  };
  walk(root, 0);
  return out;
}
function antigravityFiles(root) {
  const out = [];
  for (const conv of listDir(root)) {
    if (!conv.isDirectory() || !CHAT_ID_RE.test(conv.name)) continue;
    const f = path.join(root, conv.name, ".system_generated", "logs", "transcript.jsonl");
    if (safeStat(f)?.isFile()) out.push({ source: "antigravity", file: f, stem: conv.name });
  }
  return out;
}

function parseFile(c) { return parseLinesOf(c, readLines(c.file)); }

function parseLinesOf(c, lines) {
  if (c.source === "claude") return parseClaudeSession(lines, c.stem);
  if (c.source === "codex") return parseCodexSession(lines, c.stem);
  return parseAntigravityTranscript(lines, c.stem);
}

function summaryOf(c, parsed, mtime) {
  return {
    id: parsed.id, source: c.source, sourceLabel: SOURCE_LABEL[c.source], key: importedKey(c.source, parsed.id),
    projectPath: parsed.projectPath || null, title: titleOf(parsed.messages), updatedAt: parsed.lastAt || mtime,
    messageCount: parsed.messages.length, resumeSessionId: parsed.resumeSessionId || null,
  };
}

/**
 * Fast read-only scan of every importable chat, newest first. Only the newest `limit` files per source (by mtime) are
 * parsed. Chats without a single user / assistant turn are left out.
 */
export function listImportableChats({ homeDir = os.homedir(), limit = 80, sources = IMPORT_SOURCES, extraDirs = {}, roots = null, withMessages = false } = {}) {
  const rootLists = roots || importRootLists(homeDir, extraDirs);
  const lim = Math.max(1, Math.min(500, Number(limit) || 80));
  const found = [];
  const finders = { claude: claudeFiles, codex: codexFiles, antigravity: antigravityFiles };
  for (const s of sources) {
    if (!finders[s]) continue;
    const files = (rootLists[s] || []).flatMap((r) => finders[s](r)).map((c) => ({ ...c, mtime: safeStat(c.file)?.mtimeMs || 0 })).sort((a, b) => b.mtime - a.mtime).slice(0, lim);
    for (const c of files) {
      const parsed = parseFile(c);
      if (!parsed.messages.length || !CHAT_ID_RE.test(String(parsed.id || ""))) continue;
      found.push(withMessages ? { ...summaryOf(c, parsed, c.mtime), messages: parsed.messages } : summaryOf(c, parsed, c.mtime));
    }
  }
  const seen = new Set();
  return found.filter((x) => (seen.has(x.key) ? false : seen.add(x.key))).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, lim);
}

/** Load the full turns of one chat. Throws {status: 400} on a bad id / source, {status: 404} when not found. */
export function loadChat({ homeDir = os.homedir(), source, id, extraDirs = {} } = {}) {
  if (!IMPORT_SOURCES.includes(source)) throw Object.assign(new Error(`source must be one of ${IMPORT_SOURCES.join(", ")}`), { status: 400 });
  if (typeof id !== "string" || !CHAT_ID_RE.test(id) || id.includes("..")) throw Object.assign(new Error("invalid chat id"), { status: 400 });
  const roots = importRootLists(homeDir, extraDirs)[source];
  let cands = [];
  if (source === "claude") cands = roots.flatMap(claudeFiles).filter((c) => c.stem === id);
  else if (source === "codex") cands = roots.flatMap(codexFiles).filter((c) => c.stem === id || c.stem.endsWith(id));
  else {
    for (const r of roots) {
      const f = path.join(r, id, ".system_generated", "logs", "transcript.jsonl");
      if (safeStat(f)?.isFile()) cands.push({ source, file: f, stem: id });
    }
  }
  if (!cands.length && source !== "antigravity") {
    // The id may come from inside the file (sessionId / session_meta) rather than the file name.
    const all = roots.flatMap(source === "claude" ? claudeFiles : codexFiles);
    cands = all.filter((c) => { try { return fs.readFileSync(c.file, "utf8").slice(0, 64 * 1024).includes(id); } catch { return false; } });
  }
  for (const c of cands) {
    const resolved = path.resolve(c.file);
    if (!roots.some((r) => resolved.startsWith(path.resolve(r) + path.sep))) continue; // containment (defence in depth)
    const parsed = parseFile(c);
    if (parsed.id !== id && c.stem !== id && !c.stem.endsWith(id)) continue;
    if (!parsed.messages.length) continue;
    return { ...summaryOf(c, parsed, safeStat(c.file)?.mtimeMs || Date.now()), id, key: importedKey(source, id), messages: parsed.messages };
  }
  throw Object.assign(new Error("chat not found"), { status: 404 });
}

// ---------------------------------------------------------------- shared import into the state store

/**
 * Create a Hivemind thread from a loaded chat ({ source, key, title, projectPath, resumeSessionId, messages }).
 * Idempotent by importedKey (source:sessionId): returns { thread, created }.
 */
export function importChatIntoStore(store, chat, { save = true } = {}) {
  let projectId = null;
  if (chat.projectPath) {
    const norm = (x) => path.resolve(x).toLowerCase();
    const match = store.state.projects.find((pr) => { try { return norm(pr.path) === norm(chat.projectPath); } catch { return false; } });
    if (match) projectId = match.id;
    else { try { projectId = store.addProject({ name: path.basename(chat.projectPath) || "Imported", path: chat.projectPath }, { save }).id; } catch { projectId = null; } }
  }
  if (!projectId) projectId = store.state.activeProjectId || null;
  return store.importThread({ title: `${chat.title}`, projectId, importedFrom: chat.source, importedKey: chat.key, resumeSessionId: chat.resumeSessionId, messages: chat.messages }, { save });
}

/** Cap for the installer's one-time automatic import (newest chats first; the rest stay one click away in Import). */
export const AUTO_IMPORT_MAX = 200;

/** Let the HTTP server (and the splash's /api/health poll) run between import chunks. */
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
/** Candidate files stat-ed (or chats parsed) per chunk before yielding back to the event loop. */
export const AUTO_IMPORT_CHUNK = 8;

/**
 * v1.2.3: first-launch automatic import of the folders picked on the installer's "Import Chats from Other CLIs" page.
 * Read-only on the CLI side; deduped by importedKey so it never creates duplicate threads. Never rejects.
 * dirs: { claude?, codex?, antigravity? } (empty / missing = that CLI was unticked).
 *
 * Non-blocking: candidate files from every source are ranked by mtime FIRST (stat only), so just the newest `limit`
 * files are ever read (async, one at a time); the loop yields (setImmediate) between small chunks so /api/health stays
 * responsive; threads are inserted with { save: false } and state.json is written ONCE at the end.
 * `readFile` is injectable for tests (records which files were actually read); `shouldStop` ends it early (server close).
 */
export async function autoImportChats(store, dirs = {}, { limit = AUTO_IMPORT_MAX, chunk = AUTO_IMPORT_CHUNK, readFile, shouldStop = () => false } = {}) {
  const roots = {};
  for (const s of IMPORT_SOURCES) { const d = cleanImportDir(dirs?.[s]); if (d) roots[s] = [d]; }
  const sources = Object.keys(roots);
  const result = { imported: 0, skipped: 0, failed: 0, sources };
  if (!sources.length) return result;
  const lim = Math.max(1, Math.min(500, Number(limit) || AUTO_IMPORT_MAX));
  const step = Math.max(1, Number(chunk) || AUTO_IMPORT_CHUNK);
  const finders = { claude: claudeFiles, codex: codexFiles, antigravity: antigravityFiles };
  // 1) discover + stat (no file contents yet), newest first across ALL sources, keep only the newest `lim`.
  let cands = [];
  try {
    for (const s of sources) {
      for (const r of roots[s]) cands.push(...finders[s](r));
      await yieldToLoop();
    }
    for (let i = 0; i < cands.length; i++) {
      try { cands[i].mtime = (await fs.promises.stat(cands[i].file)).mtimeMs || 0; } catch { cands[i].mtime = -1; }
      if ((i + 1) % (step * 8) === 0) await yieldToLoop();
    }
  } catch { result.failed++; return result; }
  cands = cands.filter((c) => c.mtime >= 0).sort((a, b) => b.mtime - a.mtime).slice(0, lim);
  // 2) read + parse + insert one chat at a time (only one chat's messages in memory), yielding between chunks.
  const seen = new Set();
  let dirty = false;
  for (let i = 0; i < cands.length; i++) {
    if (shouldStop()) break;
    const c = cands[i];
    try {
      const parsed = parseLinesOf(c, await readLinesAsync(c.file, readFile));
      if (parsed.messages.length && CHAT_ID_RE.test(String(parsed.id || ""))) {
        const chat = { ...summaryOf(c, parsed, c.mtime), messages: parsed.messages };
        if (seen.has(chat.key) || store.findThreadByImportedKey(chat.key)) result.skipped++;
        else {
          seen.add(chat.key);
          const { created } = importChatIntoStore(store, chat, { save: false });
          if (created) { result.imported++; dirty = true; } else result.skipped++;
        }
      }
    } catch { result.failed++; }
    if ((i + 1) % step === 0) await yieldToLoop();
  }
  // 3) one atomic state.json write for the whole batch.
  if (dirty) { try { store.save(); } catch { result.failed++; } }
  return result;
}
