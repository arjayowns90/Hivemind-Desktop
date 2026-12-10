// 1-click CLI chat import: read-only scanners for Claude Code, Codex CLI and Antigravity session logs.
// Zero external dependencies; the home folder is injectable so tests run against mocked session files only.
// Nothing here ever writes to a CLI's own files.
//
// v1.2.3 chat-import fix (schema-driven, works for every install - nothing user-specific is hard-coded):
//  - streaming line reader (fs.createReadStream -> optional zlib zstd -> readline): no whole-file size cap, so 1 GB
//    Claude logs and 280 MB compressed Codex rollouts import fine; only the newest MAX_MESSAGES turns are kept.
//  - head-only classification BEFORE ranking / capping, capped PER SOURCE: headless worker runs (Claude `sdk-*`
//    entrypoints, `codex exec`), sub-agents (Antigravity children, Claude sidechains, Codex sub-agent threads),
//    scheduled runs and released (deleted) Claude sessions are hidden by default and only counted.
//  - real titles: Antigravity annotations/<id>.pbtxt, Claude custom-title lines / <sid>/custom-title.json /
//    sessions-index.json, Codex session_index.jsonl; fallback = first cleaned user message.
//  - real per-message timestamps + structured `steps` (tool calls / commands / edits / thinking / sub-agents),
//    `attachments` (uploaded images / files) and `durationMs` ("Worked for ...") on each message.
//  - importChatIntoStore NEVER creates projects: a chat joins an existing project only when its cwd is inside it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import zlib from "node:zlib";
import { cleanUserTurn, cleanUserText, attachmentFromPath } from "../web/import_text.js";

export { cleanUserText, cleanUserTurn };

export const IMPORT_SOURCES = Object.freeze(["claude", "codex", "antigravity"]);
export const SOURCE_LABEL = Object.freeze({ claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" });
export const CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** zstd streaming decompression is in node:zlib from Node 22.15 / 23.8 on. */
export const ZSTD_SUPPORTED = typeof zlib.createZstdDecompress === "function";
export const ZSTD_NOTE = "Requires Node 22.15+ to read compressed Codex logs";
/** Newest turns kept per imported thread (state.json holds every message inline and is rewritten on each message). */
export const MAX_MESSAGES = 500;
export const OMITTED_NOTICE = (n) => `Earlier turns omitted (showing newest ${n})`;
/** Hidden-run kinds (never auto-imported; listed only with ?all=1). */
export const HIDDEN_KINDS = Object.freeze(["headless", "subagent", "scheduled", "released"]);
const MSG_MAX = 200_000;
const STEP_MAX = 40;
const STEP_TEXT = 240;
const QUICK_PARSE_MAX = 8 * 1024 * 1024; // listing parses small chats fully (for exact counts); bigger ones once, then cached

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
const readText = (p, max = 1024 * 1024) => { try { const st = fs.statSync(p); if (!st.isFile() || st.size > max) return null; return fs.readFileSync(p, "utf8"); } catch { return null; } };
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
const isZst = (f) => /\.zst$/i.test(f);

// ---------------------------------------------------------------- streaming reader

/**
 * Async line iterator over a (possibly zstd-compressed) log: fs.createReadStream -> zlib.createZstdDecompress() ->
 * readline. Never loads the whole file. Throws a clean error for .zst files on a Node without zstd.
 */
export async function* streamLines(file, { zstd = ZSTD_SUPPORTED } = {}) {
  if (isZst(file) && (!zstd || !ZSTD_SUPPORTED)) throw Object.assign(new Error(ZSTD_NOTE), { status: 422, code: "ZSTD_UNSUPPORTED" });
  const input = fs.createReadStream(file);
  let src = input;
  let failed = null;
  const fail = (e) => { if (!failed) failed = e; };
  input.on("error", fail);
  if (isZst(file)) {
    src = zlib.createZstdDecompress();
    src.on("error", fail);
    input.on("error", (e) => src.destroy(e));
    input.pipe(src);
  }
  const rl = readline.createInterface({ input: src, crlfDelay: Infinity });
  src.on("error", () => rl.close());
  input.on("error", () => rl.close());
  try {
    for await (const line of rl) { if (failed) break; yield line; }
  } finally {
    rl.close(); input.destroy(); if (src !== input) src.destroy();
  }
  if (failed) throw failed;
}

/** First `bytes` bytes of a log (decompressed for .zst) as text; "" when unreadable. */
export async function readHead(file, bytes = 64 * 1024, { zstd = ZSTD_SUPPORTED } = {}) {
  if (!isZst(file)) {
    let fd = null;
    try {
      fd = await fs.promises.open(file, "r");
      const buf = Buffer.alloc(bytes);
      const { bytesRead } = await fd.read(buf, 0, bytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } catch { return ""; } finally { try { await fd?.close(); } catch { /* ignore */ } }
  }
  if (!zstd || !ZSTD_SUPPORTED) return "";
  return new Promise((resolve) => {
    const chunks = []; let n = 0; let done = false;
    const input = fs.createReadStream(file);
    const dec = zlib.createZstdDecompress();
    const finish = () => { if (done) return; done = true; input.destroy(); dec.destroy(); resolve(Buffer.concat(chunks).subarray(0, bytes).toString("utf8")); };
    dec.on("data", (c) => { chunks.push(c); n += c.length; if (n >= bytes) finish(); });
    dec.on("end", finish); dec.on("error", finish); input.on("error", finish);
    input.pipe(dec);
  });
}

/** Last `bytes` bytes of a plain log ("" for .zst / unreadable). Used for Claude's latest custom-title line. */
async function readTail(file, bytes = 256 * 1024) {
  if (isZst(file)) return "";
  let fd = null;
  try {
    fd = await fs.promises.open(file, "r");
    const { size } = await fd.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(Math.min(bytes, size));
    const { bytesRead } = await fd.read(buf, 0, buf.length, start);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch { return ""; } finally { try { await fd?.close(); } catch { /* ignore */ } }
}

const parseJsonLine = (line) => { try { const j = JSON.parse(line); return j && typeof j === "object" ? j : null; } catch { return null; } };
const completeLines = (text) => { const i = text.lastIndexOf("\n"); return (i < 0 ? [] : text.slice(0, i).split("\n")); };
const jsonStr = (s) => { try { return JSON.parse(`"${s}"`); } catch { return s; } };
const firstField = (text, key) => { const m = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text); return m ? jsonStr(m[1]) : null; };

// ---------------------------------------------------------------- content helpers

/** Plain text of a message content value: string, or an array of { type: "text" | "input_text" | "output_text", text }. */
export function contentText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (typeof b === "string") return b;
      if (!b || typeof b !== "object") return "";
      if (["text", "input_text", "output_text", "Text"].includes(b.type) && typeof b.text === "string") return b.text;
      if (!b.type && typeof b.text === "string") return b.text;
      return "";
    }).filter(Boolean).join("\n");
  }
  if (c && typeof c === "object" && typeof c.text === "string") return c.text;
  return "";
}

export const tsOf = (v) => { const n = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v || ""); return Number.isFinite(n) && n > 0 ? n : null; };
/** User turns that are tool / harness noise, never something the person typed. */
export const SYSTEMISH = /^\s*<(?:environment_context|user_instructions|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|user-prompt-submit-hook|turn_aborted|external_browser_tabs|external_codex_apps_[\w-]*|task-notification|scheduled-task|permissions instructions)[\s>]|^\s*# AGENTS\.md (?:instructions|in\b)|^Caveat: The messages below were generated|^\[Request interrupted by user/;
const clip = (s, n = STEP_TEXT) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const capText = (t) => (t.length > MSG_MAX ? `${t.slice(0, MSG_MAX)}\n…[truncated]` : t);

/** Step kind from a tool name (generic across the three CLIs). */
export function stepKind(name) {
  const n = String(name || "").toLowerCase();
  if (/^(bash|powershell|pwsh|cmd)$/.test(n) || /command|shell|terminal|commandexecution/.test(n)) return "command";
  if (/agent|^task$|swarm/.test(n)) return "agent";
  if (/edit|write|patch|replace|create_file|filechange|notebook/.test(n)) return "edit";
  if (/search|grep|glob|find|fetch|browse|web/.test(n)) return "search";
  if (/read|view|^cat$|open_file|imageview/.test(n)) return "read";
  return "tool";
}
const SUMMARY_KEYS = ["toolSummary", "description", "CommandLine", "command", "cmd", "file_path", "AbsolutePath", "TargetFile", "path", "filePath", "notebook_path", "pattern", "query", "Query", "url", "Url", "prompt", "title", "subagent_type"];
/** One-line summary of a tool call's arguments (object or JSON string). */
export function argSummary(args) {
  let a = args;
  if (typeof a === "string") { const j = parseJsonLine(a); if (j) a = j; else return clip(a); }
  if (!a || typeof a !== "object") return "";
  for (const k of SUMMARY_KEYS) {
    const v = a[k];
    if (typeof v === "string" && v.trim()) return clip(v);
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === "string")) return clip(v.join(" "));
  }
  for (const v of Object.values(a)) if (typeof v === "string" && v.trim()) return clip(v);
  return "";
}
const mkStep = (name, summary, kind = stepKind(name)) => ({ kind, name: clip(name, 80) || kind, summary: clip(summary) });
/** Files touched by an apply_patch body ("*** Update File: x" lines). */
const patchFiles = (input) => [...String(input || "").matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim());

// ---------------------------------------------------------------- turn builder (shared by all three parsers)

/**
 * Collects messages while a log streams by: merges consecutive assistant fragments, hangs pending tool steps on the
 * assistant reply they belong to, tracks per-turn durations and keeps only the newest `max` messages (ring buffer).
 */
class Turns {
  constructor(max = MAX_MESSAGES) {
    this.max = Math.max(1, max); this.msgs = []; this.dropped = 0; this.total = 0;
    this.lastAt = null; this.turnStart = null; this.pending = []; this.byId = new Map(); this.queue = [];
    this.turnHasAssistant = false; this.firstUser = null;
  }
  touch(at) { if (at && (!this.lastAt || at > this.lastAt)) this.lastAt = at; }
  trim() { if (this.msgs.length > this.max * 2) { const cut = this.msgs.length - this.max; this.msgs.splice(0, cut); this.dropped += cut; } }
  addStep(step, id = null) {
    if (!step) return null;
    if (this.pending.length < STEP_MAX) this.pending.push(step); else this.pendingMore = (this.pendingMore || 0) + 1;
    if (id) this.byId.set(id, step);
    if (step.kind !== "thinking" && step.kind !== "note") this.queue.push(step); // only tool calls get a result line
    return step;
  }
  resolve(id, ok) { const s = this.byId.get(id); if (s) s.status = ok ? "done" : "error"; }
  resolveNext(status) { const s = this.queue.shift(); if (s) s.status = status; }
  /** Pending steps with no reply text yet join the turn's last assistant message (if any). */
  flushPending() {
    if (!this.pending.length) return;
    const last = this.msgs[this.msgs.length - 1];
    if (last && last.role === "assistant" && this.turnHasAssistant) last.steps = [...(last.steps || []), ...this.pending].slice(0, STEP_MAX);
    this.pending = []; this.pendingMore = 0;
  }
  user(raw, at, extraAttachments = []) {
    const { text, attachments } = cleanUserTurn(raw);
    const atts = [...attachments];
    for (const a of extraAttachments) if (a && !atts.some((x) => x.path && x.path === a.path)) atts.push(a);
    if (!text && !atts.length) return false;
    if (text && SYSTEMISH.test(text)) return false;
    this.flushPending();
    this.touch(at);
    const m = { role: "user", text: capText(text), at: at || null };
    if (atts.length) m.attachments = atts.slice(0, 20);
    this.msgs.push(m); this.total++;
    if (this.firstUser == null && text) this.firstUser = text;
    this.turnStart = at || null; this.turnHasAssistant = false; this.byId.clear(); this.queue = [];
    this.trim();
    return true;
  }
  assistant(raw, at) {
    const t = String(raw ?? "").trim();
    if (!t) return false;
    this.touch(at);
    const last = this.msgs[this.msgs.length - 1];
    if (last && last.role === "assistant" && this.turnHasAssistant) {
      last.text = capText(`${last.text}\n\n${t}`);
      if (this.pending.length) last.steps = [...(last.steps || []), ...this.pending].slice(0, STEP_MAX);
      if (at) last.at = at;
    } else {
      const m = { role: "assistant", text: capText(t), at: at || null };
      if (this.pending.length) m.steps = this.pending.slice(0, STEP_MAX);
      this.msgs.push(m); this.total++; this.turnHasAssistant = true;
    }
    this.pending = []; this.pendingMore = 0;
    const cur = this.msgs[this.msgs.length - 1];
    if (at && this.turnStart && at >= this.turnStart && !cur.durationFixed) cur.durationMs = at - this.turnStart;
    this.trim();
    return true;
  }
  /** Explicit turn duration from the log (Codex task_complete.duration_ms, Claude turn_duration). */
  turnDuration(ms) {
    const n = Number(ms);
    const last = this.msgs[this.msgs.length - 1];
    if (Number.isFinite(n) && n > 0 && last && last.role === "assistant" && this.turnHasAssistant) { last.durationMs = Math.round(n); last.durationFixed = true; }
  }
  finish() {
    this.flushPending();
    let msgs = this.msgs;
    let dropped = this.dropped;
    if (msgs.length > this.max) { dropped += msgs.length - this.max; msgs = msgs.slice(-this.max); }
    msgs = msgs.map(({ durationFixed, ...m }) => m);
    if (dropped > 0) msgs = [{ role: "system", text: OMITTED_NOTICE(this.max), at: msgs[0]?.at || null, omitted: dropped }, ...msgs];
    return { messages: msgs, total: this.total, truncated: dropped > 0, lastAt: this.lastAt, firstUser: this.firstUser };
  }
}

// ---------------------------------------------------------------- per-source line handlers

/** Claude Code: <home>/.claude/projects/<slug>/<sessionId>.jsonl */
function claudeHandler(stem, max) {
  const T = new Turns(max); let sid = null; let cwd = null; let customTitle = null;
  return {
    T,
    wants: (line) => !line.startsWith('{"type":"api-request') && (line.includes('"type":"user"') || line.includes('"type":"assistant"') || line.includes('"custom-title"') || line.includes('"turn_duration"')),
    feed(j) {
      if (j.type === "custom-title" && typeof j.customTitle === "string" && j.customTitle.trim()) { customTitle = j.customTitle.trim(); return; }
      if (j.type === "system" && j.subtype === "turn_duration") { T.turnDuration(j.durationMs); return; }
      if (typeof j.sessionId === "string" && !sid) sid = j.sessionId;
      if (typeof j.cwd === "string" && !cwd) cwd = j.cwd;
      if ((j.type !== "user" && j.type !== "assistant") || j.isMeta || j.isSidechain || j.isCompactSummary || j.isVisibleInTranscriptOnly) return;
      const at = tsOf(j.timestamp);
      const c = j.message?.content;
      if (j.type === "user") {
        if (Array.isArray(c) && c.length && c.every((b) => b?.type === "tool_result")) { for (const b of c) T.resolve(b.tool_use_id, !b.is_error); return; }
        const atts = Array.isArray(c) ? c.filter((b) => b?.type === "image").map(() => ({ kind: "image", path: null, name: "Pasted image" })) : [];
        T.user(contentText(c), at, atts);
        return;
      }
      if (Array.isArray(c)) {
        for (const b of c) {
          if (!b || typeof b !== "object") continue;
          if (b.type === "tool_use") {
            const name = String(b.name || "tool");
            const step = mkStep(name, argSummary(b.input));
            if (/^(task|agent)$/i.test(name) && b.input && typeof b.input === "object") { step.kind = "agent"; step.summary = clip([b.input.subagent_type, b.input.description].filter(Boolean).join(": ") || step.summary); }
            T.addStep(step, b.id);
          } else if (b.type === "thinking") {
            const txt = clip(b.thinking || "");
            const secs = Number(j.thinkingDurationMs) > 0 ? `${Math.max(1, Math.round(j.thinkingDurationMs / 1000))}s` : "";
            T.addStep({ kind: "thinking", name: "Thinking", summary: txt || (secs ? `Thought for ${secs}` : "Thought") });
          } else if (b.type === "text") T.assistant(b.text, at);
        }
      } else T.assistant(contentText(c), at);
    },
    result() {
      const r = T.finish();
      const id = CHAT_ID_RE.test(String(stem || "")) ? stem : (CHAT_ID_RE.test(String(sid || "")) ? sid : stem);
      return { id, projectPath: cwd, ...r, customTitle, resumeSessionId: id };
    },
  };
}

/** Codex CLI / Desktop: <home>/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst] (session_meta + response_item / event_msg). */
function codexHandler(stem, max) {
  // Two views of the same log: response_item messages (preferred) and event_msg items (fallback for logs without them).
  const R = new Turns(max); const E = new Turns(max);
  let id = null; let cwd = null; let rNotes = []; let eNotes = [];
  const endTurn = (T, notes, at) => { if (!T.turnHasAssistant && notes.length) T.assistant(notes[notes.length - 1], at); notes.length = 0; };
  const both = (fn) => { fn(R); fn(E); };
  return {
    T: R,
    wants: (line) => line.includes('"type":"response_item"') || line.includes('"type":"event_msg"') || line.includes('"type":"session_meta"') || (!line.includes('"type":"') && line.includes('"role":')) || line.includes('"role":"user"') || line.includes('"role":"assistant"'),
    feed(j) {
      const at = tsOf(j.timestamp);
      const p = j.payload && typeof j.payload === "object" ? j.payload : j;
      if (j.type === "session_meta") { if (typeof p.id === "string") id = p.id; if (typeof p.cwd === "string") cwd = p.cwd; return; }
      if (j.type === "event_msg") {
        if (p.type === "task_started") { endTurn(R, rNotes, at); endTurn(E, eNotes, at); return; }
        if (p.type === "task_complete" || p.type === "turn_aborted") { endTurn(R, rNotes, at); endTurn(E, eNotes, at); both((T) => T.turnDuration(p.duration_ms)); return; }
        if (p.type === "user_message") { endTurn(E, eNotes, at); E.user(p.message, at, (p.images || []).map(() => ({ kind: "image", path: null, name: "Image" }))); return; }
        if (p.type === "agent_message") { E.assistant(p.message, at); return; }
        if (p.type === "item_completed" && p.item && typeof p.item === "object") {
          const it = p.item;
          if (it.type === "UserMessage") { endTurn(E, eNotes, at); E.user(contentText(it.content), at); }
          else if (it.type === "AgentMessage") { const t = contentText(it.content); if (it.phase === "commentary") { eNotes.push(t); E.addStep({ kind: "note", name: "Update", summary: clip(t) }); } else E.assistant(t, at); }
          else if (it.type === "CommandExecution") E.addStep(mkStep("shell", Array.isArray(it.command) ? it.command[it.command.length - 1] : it.command, "command"));
          else if (it.type === "FileChange") for (const f of Object.keys(it.changes || {}).slice(0, 10)) E.addStep(mkStep("edit", f, "edit"));
          else if (it.type === "McpToolCall") E.addStep(mkStep(`${it.server || "mcp"}.${it.tool || "tool"}`, argSummary(it.arguments), "tool"));
          else if (it.type === "WebSearch" || it.type === "Extension") E.addStep(mkStep("web_search", it.query || argSummary(it.action), "search"));
          else if (it.type === "SubAgentActivity" && it.kind === "started") E.addStep(mkStep("sub-agent", [it.agent_path, it.model].filter(Boolean).join(" · "), "agent"));
          else if (it.type === "ImageView") E.addStep(mkStep("view_image", it.path, "read"));
        }
        return;
      }
      if (j.type === "response_item" || (!j.type && p.role)) {
        if (p.type === "message" || (!j.type && p.role)) {
          if (p.role === "user") { endTurn(R, rNotes, at); R.user(contentText(p.content), at, (Array.isArray(p.content) ? p.content : []).filter((b) => b?.type === "input_image").map(() => ({ kind: "image", path: null, name: "Image" }))); }
          else if (p.role === "assistant") {
            const t = contentText(p.content);
            if (p.phase === "commentary") { rNotes.push(t); R.addStep({ kind: "note", name: "Update", summary: clip(t) }); } else R.assistant(t, at);
          }
          return;
        }
        if (p.type === "function_call" || p.type === "local_shell_call") {
          const name = String(p.name || (p.type === "local_shell_call" ? "shell" : "tool"));
          R.addStep(mkStep(name, argSummary(p.arguments ?? p.action)), p.call_id);
        } else if (p.type === "custom_tool_call") {
          const files = patchFiles(p.input);
          if (files.length) for (const f of files.slice(0, 10)) R.addStep(mkStep(p.name || "apply_patch", f, "edit"), p.call_id);
          else R.addStep(mkStep(p.name || "tool", argSummary(p.input)), p.call_id);
        } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
          const out = typeof p.output === "string" ? p.output : contentText(p.output?.content ?? p.output);
          const code = /Exit code: (-?\d+)/.exec(out || "");
          R.resolve(p.call_id, code ? code[1] === "0" : !/^(?:error|approval required|failed)/i.test(String(out || "").trim()));
        } else if (p.type === "web_search_call") R.addStep(mkStep("web_search", p.action?.query || "", "search"));
        else if (p.type === "reasoning") {
          const s = (Array.isArray(p.summary) ? p.summary : []).map((x) => x?.text || "").filter(Boolean).join(" ");
          if (s) R.addStep({ kind: "thinking", name: "Thinking", summary: clip(s) });
        }
      }
    },
    result() {
      endTurn(R, rNotes, null); endTurn(E, eNotes, null);
      const rr = R.finish(); const er = E.finish();
      const r = rr.total ? rr : er;
      const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
      const sid = m ? m[1] : (CHAT_ID_RE.test(String(id || "")) ? id : stem);
      return { id: sid, projectPath: cwd, ...r, resumeSessionId: sid };
    },
  };
}

const AGY_TYPES = new Set(["USER_INPUT", "PLANNER_RESPONSE", "GENERIC", "SYSTEM_MESSAGE", "CHECKPOINT", "ERROR_MESSAGE"]);
/** Antigravity: <home>/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript[_full].jsonl */
function antigravityHandler(folderId, max) {
  const T = new Turns(max); let cwd = null;
  return {
    T,
    wants: (line) => line.includes('"type":"USER_INPUT"') || line.includes('"type":"PLANNER_RESPONSE"') || line.includes('"type":"GENERIC"') || line.includes('"role":'),
    /** GENERIC tool-result lines can be huge: their status is read from the line head without JSON.parse. */
    peek(line) {
      const head = line.slice(0, 400);
      if (!head.includes('"type":"GENERIC"')) return null;
      const st = /"status":"(\w+)"/.exec(head);
      return { type: "GENERIC", status: st ? st[1] : "" };
    },
    feed(j) {
      if (AGY_TYPES.has(j.type)) {
        const at = tsOf(j.created_at ?? j.timestamp);
        if (j.type === "USER_INPUT") {
          const media = (Array.isArray(j.media) ? j.media : []).map((x) => attachmentFromPath(x?.uri || x?.path || "")).filter(Boolean);
          T.user(contentText(j.content), at, media);
        } else if (j.type === "PLANNER_RESPONSE") {
          if (j.status === "ERROR" || j.status === "CANCELED") return;
          if (typeof j.thinking === "string" && j.thinking.trim()) T.addStep({ kind: "thinking", name: "Thinking", summary: clip(j.thinking) });
          for (const tc of Array.isArray(j.tool_calls) ? j.tool_calls : []) T.addStep(mkStep(tc?.name || "tool", argSummary(tc?.args)));
          T.assistant(contentText(j.content), at);
        } else if (j.type === "GENERIC") {
          if (j.status === "DONE") T.resolveNext("done"); else if (j.status === "ERROR") T.resolveNext("error"); else if (j.status === "CANCELED") T.resolveNext("canceled");
        }
        return;
      }
      // legacy / other shapes: { role | type | source, content | text | parts }
      const at = tsOf(j.timestamp ?? j.time ?? j.createdAt ?? j.created_at);
      if (typeof j.cwd === "string" && !cwd) cwd = j.cwd;
      const m = j.message && typeof j.message === "object" ? j.message : j;
      let role = String(m.role || j.role || j.type || j.source || "").toLowerCase();
      if (["model", "agent", "assistant", "planner", "planner_response", "bot"].includes(role)) role = "assistant";
      else if (["user", "human", "user_input"].includes(role)) role = "user";
      else return;
      const text = contentText(m.content ?? m.text ?? m.parts ?? j.content ?? j.text);
      if (role === "user") T.user(text, at); else T.assistant(text, at);
    },
    result() { const r = T.finish(); return { id: folderId, projectPath: cwd, ...r, resumeSessionId: null }; },
  };
}

const HANDLERS = { claude: claudeHandler, codex: codexHandler, antigravity: antigravityHandler };
const runSync = (h, lines) => { for (const j of lines) if (j && typeof j === "object") h.feed(j); return h.result(); };

/** Sync parsers over already-parsed line objects (tests / small inputs). */
export function parseClaudeSession(lines, fileStem, { max = MAX_MESSAGES } = {}) { return runSync(claudeHandler(fileStem, max), lines); }
export function parseCodexSession(lines, fileStem, { max = MAX_MESSAGES } = {}) { return runSync(codexHandler(fileStem, max), lines); }
export function parseAntigravityTranscript(lines, folderId, { max = MAX_MESSAGES } = {}) { return runSync(antigravityHandler(folderId, max), lines); }

/** Stream-parse one candidate file (any size; .zst decompressed on the fly). */
export async function parseChatFile(c, { max = MAX_MESSAGES, zstd = ZSTD_SUPPORTED } = {}) {
  const h = HANDLERS[c.source](c.stem, max);
  let n = 0;
  for await (const line of streamLines(c.file, { zstd })) {
    if (++n % 5000 === 0) await yieldToLoop(); // giant logs never starve the HTTP server
    if (!line || !h.wants(line)) continue;
    const peeked = h.peek?.(line);
    if (peeked) { h.feed(peeked); continue; }
    const j = parseJsonLine(line);
    if (j) h.feed(j);
  }
  const parsed = h.result();
  rememberSummary(c, parsed);
  return parsed;
}

// ---------------------------------------------------------------- file discovery

function claudeFiles(root) {
  const out = [];
  for (const proj of listDir(root)) {
    if (!proj.isDirectory()) continue;
    for (const f of listDir(path.join(root, proj.name))) {
      if (f.isFile() && f.name.endsWith(".jsonl")) out.push({ source: "claude", root, file: path.join(root, proj.name, f.name), stem: f.name.slice(0, -6) });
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
      else if (e.isFile() && /\.jsonl(?:\.zst)?$/i.test(e.name)) out.push({ source: "codex", root, file: p, stem: e.name.replace(/\.jsonl(?:\.zst)?$/i, "") });
    }
  };
  walk(root, 0);
  return out;
}
/** Antigravity: transcript_full.jsonl (untruncated) when present, else transcript.jsonl. */
function antigravityFile(root, id) {
  const logs = path.join(root, id, ".system_generated", "logs");
  for (const n of ["transcript_full.jsonl", "transcript.jsonl"]) { const f = path.join(logs, n); if (safeStat(f)?.isFile()) return f; }
  return null;
}
function antigravityFiles(root) {
  const out = [];
  for (const conv of listDir(root)) {
    if (!conv.isDirectory() || !CHAT_ID_RE.test(conv.name)) continue;
    const f = antigravityFile(root, conv.name);
    if (f) out.push({ source: "antigravity", root, file: f, stem: conv.name });
  }
  return out;
}
const FINDERS = { claude: claudeFiles, codex: codexFiles, antigravity: antigravityFiles };

/** Stable chat id from the file name (Claude forks share their parent's sessionId, so the file stem is the id). */
export function idOf(c) {
  if (c.source === "codex") { const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(c.stem); return m ? m[1] : c.stem; }
  return c.stem;
}

// ---------------------------------------------------------------- classification (head only)

/**
 * Classify a candidate from the head of its log only. Returns { kind, cwd } where kind is "chat" | "headless" |
 * "subagent" | "scheduled" | "released" | "empty" | "unreadable".
 */
export async function classifyChat(c, { zstd = ZSTD_SUPPORTED } = {}) {
  if (c.source === "antigravity") {
    const head = await readHead(c.file, 8 * 1024);
    const first = head.split("\n")[0] || "";
    const type = /"type":"([A-Z_]+)"/.exec(first.slice(0, 600))?.[1];
    if (type) return { kind: type === "USER_INPUT" ? "chat" : "subagent", cwd: null };
    if (!first.trim()) return { kind: "empty", cwd: null };
    return { kind: /"role":"(?:user|human)"/i.test(first) ? "chat" : "subagent", cwd: firstField(first, "cwd") };
  }
  if (c.source === "claude") {
    if (safeStat(path.join(path.dirname(c.file), `${c.stem}.desktop-released.json`))?.isFile()) return { kind: "released", cwd: null };
    const head = await readHead(c.file, 128 * 1024);
    const userAt = head.search(/"type":"(?:user|assistant)"/);
    if (userAt < 0) return { kind: head.length < 128 * 1024 ? "empty" : "chat", cwd: firstField(head, "cwd") };
    const entry = firstField(head, "entrypoint") || "";
    const cwd = firstField(head, "cwd");
    if (/^sdk/i.test(entry)) return { kind: "headless", cwd };
    if (/"isSidechain":(true|false)/.exec(head)?.[1] === "true") return { kind: "subagent", cwd };
    if (firstField(head, "turnOrigin") === "scheduled") return { kind: "scheduled", cwd };
    return { kind: "chat", cwd };
  }
  // codex
  if (isZst(c.file) && (!zstd || !ZSTD_SUPPORTED)) return { kind: "unreadable", cwd: null };
  const head = await readHead(c.file, 64 * 1024, { zstd });
  const first = head.split("\n")[0] || "";
  if (!first.includes('"session_meta"')) return { kind: first.trim() ? "chat" : "empty", cwd: null };
  const originator = firstField(first, "originator") || "";
  const srcStr = firstField(first, "source");
  const srcObj = /"source":\{/.test(first);
  const threadSource = firstField(first, "thread_source") || "";
  const cwd = firstField(first, "cwd");
  if (originator === "codex_exec" || srcStr === "exec") return { kind: "headless", cwd };
  if (srcObj || threadSource === "subagent" || /"parent_thread_id":"/.test(first)) return { kind: "subagent", cwd };
  return { kind: "chat", cwd };
}

// ---------------------------------------------------------------- titles

/** Unescape a protobuf text-format string body (\n \t \" \\ \xHH \ooo octal UTF-8 bytes). */
export function unescapeProtoString(s) {
  const bytes = [];
  const str = String(s ?? "");
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch !== "\\") { for (const b of Buffer.from(ch, "utf8")) bytes.push(b); continue; }
    const n = str[++i];
    if (n === undefined) break;
    const simple = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, "\\": 92, "'": 39, '"': 34, "?": 63 }[n];
    if (simple !== undefined) { bytes.push(simple); continue; }
    if (n === "x" || n === "X") { const m = /^[0-9a-fA-F]{1,2}/.exec(str.slice(i + 1)); if (m) { bytes.push(parseInt(m[0], 16)); i += m[0].length; continue; } }
    if (/[0-7]/.test(n)) { const m = /^[0-7]{1,3}/.exec(str.slice(i)); bytes.push(parseInt(m[0], 8) & 0xff); i += m[0].length - 1; continue; }
    for (const b of Buffer.from(n, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}
/** title:"..." from an Antigravity annotations/<id>.pbtxt file (null when missing). */
export function readPbtxtTitle(file) {
  const t = readText(file, 256 * 1024);
  if (!t) return null;
  const m = /(?:^|[\s{])title\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t);
  const v = m ? unescapeProtoString(m[1]).trim() : "";
  return v || null;
}

const codexIndexCache = new Map(); // file -> { mtime, map }
/** id -> thread_name from Codex's session_index.jsonl (last entry wins). */
export function codexThreadNames(indexFile) {
  const st = safeStat(indexFile);
  if (!st?.isFile()) return new Map();
  const hit = codexIndexCache.get(indexFile);
  if (hit && hit.mtime === st.mtimeMs && hit.size === st.size) return hit.map;
  const map = new Map();
  const text = readText(indexFile, 32 * 1024 * 1024) || "";
  for (const line of text.split(/\r?\n/)) {
    const j = parseJsonLine(line);
    if (j && typeof j.id === "string" && typeof j.thread_name === "string" && j.thread_name.trim()) map.set(j.id, j.thread_name.trim());
  }
  codexIndexCache.set(indexFile, { mtime: st.mtimeMs, size: st.size, map });
  return map;
}
const codexIndexFor = (c) => path.join(path.dirname(c.root), "session_index.jsonl");

function claudeSidecarTitle(c) {
  const dir = path.dirname(c.file);
  const j = parseJsonLine(readText(path.join(dir, c.stem, "custom-title.json"), 64 * 1024) || "");
  if (j && typeof j.customTitle === "string" && j.customTitle.trim()) return j.customTitle.trim();
  const idx = parseJsonLine(readText(path.join(dir, "sessions-index.json"), 8 * 1024 * 1024) || "");
  const entries = Array.isArray(idx?.entries) ? idx.entries : Array.isArray(idx) ? idx : [];
  const e = entries.find((x) => x && (x.sessionId === c.stem || x.id === c.stem));
  for (const k of ["customTitle", "title", "summary"]) if (e && typeof e[k] === "string" && e[k].trim()) return e[k].trim();
  return null;
}
const lastCustomTitle = (text) => {
  let t = null;
  for (const m of String(text || "").matchAll(/"type":"custom-title","customTitle":"((?:[^"\\]|\\.)*)"/g)) { const v = jsonStr(m[1]).trim(); if (v) t = v; }
  return t;
};

/** Short title from a first user message (first non-empty line, markdown heading marks dropped). */
export function titleFromText(text) {
  const line = String(text || "").split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) || "";
  const t = line.replace(/\s+/g, " ").trim();
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
}

/** Real title of a chat: CLI-provided title first, then the first cleaned user message, then "Untitled chat". */
export async function resolveTitle(c, parsed = null) {
  let t = null;
  if (c.source === "antigravity") t = readPbtxtTitle(path.join(path.dirname(c.root), "annotations", `${c.stem}.pbtxt`));
  else if (c.source === "codex") t = codexThreadNames(codexIndexFor(c)).get(idOf(c)) || null;
  else {
    t = parsed?.customTitle || lastCustomTitle(await readTail(c.file)) || claudeSidecarTitle(c) || lastCustomTitle(await readHead(c.file, 128 * 1024));
  }
  if (!t && parsed?.firstUser) t = titleFromText(parsed.firstUser);
  if (!t) {
    const first = await firstUserFromHead(c);
    if (first) t = titleFromText(first);
  }
  return (t || "Untitled chat").slice(0, 200);
}

async function firstUserFromHead(c) {
  const head = await readHead(c.file, 512 * 1024);
  if (!head) return null;
  const h = HANDLERS[c.source](c.stem, 50);
  for (const line of completeLines(head)) { if (!h.wants(line)) continue; const p = h.peek?.(line); if (p) { h.feed(p); continue; } const j = parseJsonLine(line); if (j) h.feed(j); if (h.T?.firstUser) break; }
  return h.T?.firstUser || null;
}

// ---------------------------------------------------------------- summary cache (counts of big chats parsed once)

const summaryCache = new Map();
const cacheKey = (c) => { const st = safeStat(c.file); return st ? `${c.file}|${st.size}|${st.mtimeMs}` : null; };
function rememberSummary(c, parsed) {
  const k = cacheKey(c); if (!k) return;
  if (summaryCache.size > 4000) summaryCache.delete(summaryCache.keys().next().value);
  summaryCache.set(k, { total: parsed.total ?? parsed.messages.filter((m) => m.role !== "system").length, lastAt: parsed.lastAt, firstUser: parsed.firstUser, customTitle: parsed.customTitle || null, cwd: parsed.projectPath || null });
}

// ---------------------------------------------------------------- scanning

/** Every candidate file per source with stat info (no contents read). */
function discover(rootLists, sources) {
  const out = [];
  for (const s of sources) {
    if (!FINDERS[s]) continue;
    for (const r of rootLists[s] || []) for (const c of FINDERS[s](r)) { const st = safeStat(c.file); if (st) out.push({ ...c, mtime: st.mtimeMs || 0, size: st.size || 0 }); }
  }
  return out;
}

function summaryOf(c, { title, parsed = null, cached = null, cwd = null, kind = "chat", note = null }) {
  const id = parsed?.id || idOf(c);
  const total = parsed ? (parsed.total ?? parsed.messages.length) : cached ? cached.total : null;
  const out = {
    id, source: c.source, sourceLabel: SOURCE_LABEL[c.source], key: importedKey(c.source, id),
    projectPath: parsed?.projectPath || cached?.cwd || cwd || null, title, updatedAt: parsed?.lastAt || cached?.lastAt || c.mtime || Date.now(),
    messageCount: total, sizeBytes: c.size ?? null, resumeSessionId: c.source === "antigravity" ? null : id, kind, hidden: kind !== "chat",
  };
  if (note) out.note = note;
  return out;
}

/**
 * Read-only scan of every importable chat. Classification happens BEFORE ranking and the cap applies PER SOURCE, so
 * one source's sub-agents can never starve another. Returns { chats, hidden: { headless, subagent, scheduled,
 * released }, zstdSupported }. includeHidden adds the hidden runs (flagged hidden: true).
 */
export async function scanImportableChats({ homeDir = os.homedir(), limit = 200, sources = IMPORT_SOURCES, extraDirs = {}, roots = null, withMessages = false, includeHidden = false, zstd = ZSTD_SUPPORTED, chunk = 16 } = {}) {
  const rootLists = roots || importRootLists(homeDir, extraDirs);
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  const cands = discover(rootLists, sources);
  const hidden = { headless: 0, subagent: 0, scheduled: 0, released: 0 };
  const kept = [];
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const cls = await classifyChat(c, { zstd });
    c.kind = cls.kind; c.cwd = cls.cwd;
    if (cls.kind in hidden) hidden[cls.kind]++;
    if (cls.kind === "chat" || cls.kind === "unreadable" || (includeHidden && cls.kind in hidden)) kept.push(c);
    if ((i + 1) % chunk === 0) await yieldToLoop();
  }
  const chats = [];
  for (const s of sources) {
    const list = kept.filter((c) => c.source === s).sort((a, b) => b.mtime - a.mtime);
    const visible = list.filter((c) => c.kind === "chat" || c.kind === "unreadable").slice(0, lim);
    const extra = includeHidden ? list.filter((c) => c.kind in hidden).slice(0, lim) : [];
    for (const c of [...visible, ...extra]) {
      if (c.kind === "unreadable") {
        // Old Node without zstd: list the thread by its real title (when Codex indexed it) but do not read it.
        const name = codexThreadNames(codexIndexFor(c)).get(idOf(c));
        if (name) chats.push(summaryOf(c, { title: name, kind: "chat", note: ZSTD_NOTE }));
        continue;
      }
      let parsed = null;
      const k = cacheKey(c);
      const cached = k ? summaryCache.get(k) : null;
      const est = isZst(c.file) ? c.size * 6 : c.size;
      try { if (withMessages || (!cached && est <= QUICK_PARSE_MAX)) parsed = await parseChatFile(c, { zstd }); } catch { parsed = null; }
      if (parsed && !parsed.messages.some((m) => m.role !== "system")) continue; // nothing importable
      if (!parsed && cached && cached.total === 0) continue; // cached as empty on an earlier scan: still nothing importable
      const title = await resolveTitle(c, parsed || (cached ? { customTitle: cached.customTitle, firstUser: cached.firstUser } : null));
      const sum = summaryOf(c, { title, parsed, cached, cwd: c.cwd, kind: c.kind });
      chats.push(withMessages && parsed ? { ...sum, messages: parsed.messages, truncated: parsed.truncated } : sum);
      await yieldToLoop();
    }
  }
  const seen = new Set();
  const out = chats.filter((x) => CHAT_ID_RE.test(String(x.id || "")) && (seen.has(x.key) ? false : seen.add(x.key))).sort((a, b) => b.updatedAt - a.updatedAt);
  return { chats: out, hidden, zstdSupported: ZSTD_SUPPORTED && zstd !== false };
}

/** Back-compat: just the visible chats, newest first (async since v1.2.3 - logs are streamed). */
export async function listImportableChats(opts = {}) { return (await scanImportableChats(opts)).chats; }

/** Load the full (newest MAX_MESSAGES) turns of one chat. Throws {status: 400} on a bad id / source, {status: 404} when not found. */
export async function loadChat({ homeDir = os.homedir(), source, id, extraDirs = {}, roots: rootsOverride = null, zstd = ZSTD_SUPPORTED, max = MAX_MESSAGES } = {}) {
  if (!IMPORT_SOURCES.includes(source)) throw Object.assign(new Error(`source must be one of ${IMPORT_SOURCES.join(", ")}`), { status: 400 });
  if (typeof id !== "string" || !CHAT_ID_RE.test(id) || id.includes("..")) throw Object.assign(new Error("invalid chat id"), { status: 400 });
  const roots = rootsOverride?.[source] || importRootLists(homeDir, extraDirs)[source];
  let cands = [];
  if (source === "antigravity") {
    for (const r of roots) { const f = antigravityFile(r, id); if (f) cands.push({ source, root: r, file: f, stem: id }); }
  } else {
    const all = roots.flatMap(FINDERS[source]);
    cands = all.filter((c) => c.stem === id || idOf(c) === id);
    if (!cands.length) {
      // The id may come from inside the file (sessionId / session_meta) rather than the file name.
      for (const c of all) { if ((await readHead(c.file, 64 * 1024, { zstd })).includes(id)) cands.push(c); }
    }
  }
  for (const c of cands) {
    const resolved = path.resolve(c.file);
    if (!roots.some((r) => resolved.startsWith(path.resolve(r) + path.sep))) continue; // containment (defence in depth)
    const st = safeStat(c.file); c.mtime = st?.mtimeMs || Date.now(); c.size = st?.size ?? null;
    const parsed = await parseChatFile(c, { zstd, max });
    if (!parsed.messages.some((m) => m.role !== "system")) continue;
    const title = await resolveTitle(c, parsed);
    return { ...summaryOf(c, { title, parsed }), id, key: importedKey(source, id), messages: parsed.messages, truncated: parsed.truncated };
  }
  throw Object.assign(new Error("chat not found"), { status: 404 });
}

// ---------------------------------------------------------------- shared import into the state store

const normPath = (p) => { try { return path.resolve(String(p)).replace(/[\\/]+$/, "").toLowerCase(); } catch { return null; } };
/** The user's own project whose folder equals or contains `cwd` (deepest match), or null. Never creates one. */
export function projectForCwd(projects, cwd) {
  const c = cwd ? normPath(cwd) : null;
  if (!c) return null;
  let best = null;
  for (const pr of projects || []) {
    const p = pr?.path ? normPath(pr.path) : null;
    if (!p) continue;
    if (c === p || c.startsWith(p + path.sep.toLowerCase()) || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`)) { if (!best || p.length > normPath(best.path).length) best = pr; }
  }
  return best;
}

/**
 * Create a Hivemind thread from a loaded chat ({ source, key, title, projectPath, resumeSessionId, messages }).
 * Idempotent by importedKey (source:sessionId): returns { thread, created }. NEVER creates a project: the thread joins
 * an existing project only when the chat's cwd is inside it, otherwise it stays unassigned (projectId null).
 */
export function importChatIntoStore(store, chat, { save = true } = {}) {
  const match = projectForCwd(store.state.projects, chat.projectPath);
  return store.importThread({
    title: `${chat.title}`, projectId: match ? match.id : null, importedFrom: chat.source, importedKey: chat.key,
    resumeSessionId: chat.resumeSessionId, importedCwd: chat.projectPath || null, messages: chat.messages,
  }, { save });
}

/** Per-source cap for automatic imports (newest chats first; the rest stay one click away in Import). */
export const AUTO_IMPORT_MAX = 200;
/** Candidate files classified (or chats parsed) per chunk before yielding back to the event loop. */
export const AUTO_IMPORT_CHUNK = 8;

/**
 * Automatic, non-blocking import: the installer's "Import Chats from Other CLIs" page (dirs = one folder per CLI) or
 * the one-time v2 re-import after the cleanup migration (roots = default + custom folders per CLI).
 * Read-only on the CLI side; only real top-level chats (classified first); capped PER SOURCE; deduped by importedKey
 * BEFORE a log is read; yields between chunks; threads inserted with { save: false } and state.json written ONCE.
 * `onRead(file)` is called for every log that is actually parsed; `shouldStop` ends it early (server close). Never rejects.
 */
export async function autoImportChats(store, dirs = {}, { roots = null, limit = AUTO_IMPORT_MAX, chunk = AUTO_IMPORT_CHUNK, onRead, shouldStop = () => false, zstd = ZSTD_SUPPORTED } = {}) {
  const rootLists = {};
  if (roots) { for (const s of IMPORT_SOURCES) if (Array.isArray(roots[s]) && roots[s].length) rootLists[s] = roots[s]; }
  else for (const s of IMPORT_SOURCES) { const d = cleanImportDir(dirs?.[s]); if (d) rootLists[s] = [d]; }
  const sources = Object.keys(rootLists);
  const result = { imported: 0, skipped: 0, failed: 0, hidden: 0, unreadable: 0, sources };
  if (!sources.length) return result;
  const lim = Math.max(1, Math.min(1000, Number(limit) || AUTO_IMPORT_MAX));
  const step = Math.max(1, Number(chunk) || AUTO_IMPORT_CHUNK);
  let cands = [];
  try {
    cands = discover(rootLists, sources);
    for (let i = 0; i < cands.length; i++) {
      if (shouldStop()) break;
      try { cands[i].kind = (await classifyChat(cands[i], { zstd })).kind; } catch { cands[i].kind = "unreadable"; }
      if ((i + 1) % step === 0) await yieldToLoop();
    }
  } catch { result.failed++; return result; }
  const pick = [];
  for (const s of sources) {
    const mine = cands.filter((c) => c.source === s);
    result.hidden += mine.filter((c) => HIDDEN_KINDS.includes(c.kind)).length;
    result.unreadable += mine.filter((c) => c.kind === "unreadable").length;
    pick.push(...mine.filter((c) => c.kind === "chat").sort((a, b) => b.mtime - a.mtime).slice(0, lim));
  }
  pick.sort((a, b) => b.mtime - a.mtime);
  const seen = new Set();
  let dirty = false;
  for (let i = 0; i < pick.length; i++) {
    if (shouldStop()) break;
    const c = pick[i];
    const key = importedKey(c.source, idOf(c));
    if (seen.has(key) || store.findThreadByImportedKey(key)) { result.skipped++; continue; }
    seen.add(key);
    try {
      onRead?.(c.file);
      const parsed = await parseChatFile(c, { zstd });
      if (parsed.messages.some((m) => m.role !== "system")) {
        const title = await resolveTitle(c, parsed);
        const chat = { ...summaryOf(c, { title, parsed }), key, messages: parsed.messages };
        const { created } = importChatIntoStore(store, chat, { save: false });
        if (created) { result.imported++; dirty = true; } else result.skipped++;
      }
    } catch { result.failed++; }
    if ((i + 1) % step === 0) await yieldToLoop();
  }
  if (dirty) { try { store.save(); } catch { result.failed++; } }
  return result;
}
