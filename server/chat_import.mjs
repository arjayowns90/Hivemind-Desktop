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

const safeStat = (p) => { try { return fs.statSync(p); } catch { return null; } };
const listDir = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };

function readLines(file) {
  const st = safeStat(file);
  if (!st?.isFile() || st.size > FILE_MAX) return [];
  let text; try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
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

function parseFile(c) {
  const lines = readLines(c.file);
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
export function listImportableChats({ homeDir = os.homedir(), limit = 80, sources = IMPORT_SOURCES } = {}) {
  const roots = importRoots(homeDir);
  const lim = Math.max(1, Math.min(500, Number(limit) || 80));
  const found = [];
  const finders = { claude: claudeFiles, codex: codexFiles, antigravity: antigravityFiles };
  for (const s of sources) {
    if (!finders[s]) continue;
    const files = finders[s](roots[s]).map((c) => ({ ...c, mtime: safeStat(c.file)?.mtimeMs || 0 })).sort((a, b) => b.mtime - a.mtime).slice(0, lim);
    for (const c of files) {
      const parsed = parseFile(c);
      if (!parsed.messages.length || !CHAT_ID_RE.test(String(parsed.id || ""))) continue;
      found.push(summaryOf(c, parsed, c.mtime));
    }
  }
  const seen = new Set();
  return found.filter((x) => (seen.has(x.key) ? false : seen.add(x.key))).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, lim);
}

/** Load the full turns of one chat. Throws {status: 400} on a bad id / source, {status: 404} when not found. */
export function loadChat({ homeDir = os.homedir(), source, id } = {}) {
  if (!IMPORT_SOURCES.includes(source)) throw Object.assign(new Error(`source must be one of ${IMPORT_SOURCES.join(", ")}`), { status: 400 });
  if (typeof id !== "string" || !CHAT_ID_RE.test(id) || id.includes("..")) throw Object.assign(new Error("invalid chat id"), { status: 400 });
  const roots = importRoots(homeDir);
  let cands = [];
  if (source === "claude") cands = claudeFiles(roots.claude).filter((c) => c.stem === id);
  else if (source === "codex") cands = codexFiles(roots.codex).filter((c) => c.stem === id || c.stem.endsWith(id));
  else {
    const f = path.join(roots.antigravity, id, ".system_generated", "logs", "transcript.jsonl");
    if (safeStat(f)?.isFile()) cands = [{ source, file: f, stem: id }];
  }
  if (!cands.length && source !== "antigravity") {
    // The id may come from inside the file (sessionId / session_meta) rather than the file name.
    const all = source === "claude" ? claudeFiles(roots.claude) : codexFiles(roots.codex);
    cands = all.filter((c) => { try { return fs.readFileSync(c.file, "utf8").slice(0, 64 * 1024).includes(id); } catch { return false; } });
  }
  for (const c of cands) {
    const resolved = path.resolve(c.file);
    if (!resolved.startsWith(path.resolve(roots[source]) + path.sep)) continue; // containment (defence in depth)
    const parsed = parseFile(c);
    if (parsed.id !== id && c.stem !== id && !c.stem.endsWith(id)) continue;
    if (!parsed.messages.length) continue;
    return { ...summaryOf(c, parsed, safeStat(c.file)?.mtimeMs || Date.now()), id, key: importedKey(source, id), messages: parsed.messages };
  }
  throw Object.assign(new Error("chat not found"), { status: 404 });
}
