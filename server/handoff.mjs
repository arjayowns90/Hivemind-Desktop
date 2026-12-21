// v1.2.8 Antigravity Catch-Up Handoff: a clean markdown summary of what happened INSIDE Hivemind Desktop on a thread,
// written to <dataDir>/handoff/<id>.md (plus a compact <dataDir>/handoff/latest.json index), so Antigravity can catch
// up by reading one file ("Catch up on what we worked on in Hivemind Desktop by reading: <path>").
//
// - Writes ONLY inside Hivemind's own <dataDir>/handoff/ folder (never into Antigravity's or any other CLI's own folders).
// - File names are strictly [a-zA-Z0-9_-]{1,80} (Antigravity conversation id for Antigravity-imported threads, the
//   Hivemind thread id otherwise); no path traversal is possible.
// - Imported threads list ONLY the Hivemind-origin (local) turns, never the imported history the CLI already has.
//   Native threads list their recent turns. Capped at HANDOFF_MAX_TURNS turns / ~HANDOFF_MAX_BYTES.
// - Atomic writes (temp + rename). Auto-refresh after a local turn on an Antigravity-imported thread is deferred and
//   error-safe, so it can never break or slow down message saving.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./state_store.mjs";

export const HANDOFF_DIR = "handoff";
export const HANDOFF_INDEX_FILE = "latest.json";
export const HANDOFF_INDEX_MAX = 30;
export const HANDOFF_MAX_TURNS = 120;
export const HANDOFF_MAX_BYTES = 120 * 1024;
export const HANDOFF_TEXT_MAX = 12_000;
export const HANDOFF_DELAY_MS = 150;
export const SAFE_HANDOFF_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
/** Windows reserved device names (CON.md, NUL.md, COM1.md ... are not usable file names on Windows). */
export const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SOURCE_LABEL = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", qwen: "Qwen Code", copilot: "GitHub Copilot CLI", aider: "Aider", opencode: "OpenCode" };
const STEP_MAX = 12;
const FILES_MAX = 50;

/**
 * Strict file-name id: [a-zA-Z0-9_-]{1,80}, or "" when nothing safe is left (never contains "." or a separator).
 * Windows reserved device names (con, nul, com1, ...) get an "h_" prefix.
 */
export function safeHandoffId(v) {
  let s = String(v ?? "").replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "").slice(0, 80);
  if (WIN_RESERVED_RE.test(s)) s = `h_${s}`;
  return SAFE_HANDOFF_ID_RE.test(s) ? s : "";
}

/** { sourceCli, externalId } of an imported thread (importedKey "<source>:<id>"), nulls for a native thread. */
export function handoffSource(t) {
  const key = typeof t?.importedKey === "string" ? t.importedKey : "";
  const i = key.indexOf(":");
  if (i > 0) return { sourceCli: key.slice(0, i), externalId: key.slice(i + 1) || null };
  return { sourceCli: t?.importedFrom ? String(t.importedFrom) : null, externalId: null };
}

export const isAntigravityThread = (t) => handoffSource(t).sourceCli === "antigravity";

/** A Hivemind-origin turn (typed in / answered inside Hivemind), as opposed to a turn imported from a CLI log. */
export const isLocalTurn = (m) => m?.origin === "local" || m?.meta?.imported !== true;

/** Handoff file id: the Antigravity conversation id for Antigravity imports, else the Hivemind thread id. */
export function handoffFileId(t) {
  const { sourceCli, externalId } = handoffSource(t);
  return (sourceCli === "antigravity" && safeHandoffId(externalId)) || safeHandoffId(t?.id) || "thread";
}

/** Absolute path of a thread's handoff file, guaranteed to sit directly inside <dataDir>/handoff/. */
export function handoffPath(dataDir, t) {
  const dir = path.resolve(dataDir, HANDOFF_DIR);
  const file = path.resolve(dir, `${handoffFileId(t)}.md`);
  if (path.dirname(file) !== dir) throw Object.assign(new Error("unsafe handoff path"), { status: 400 });
  return file;
}

const oneLine = (s, n = 200) => String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, n);
const iso = (at) => (Number.isFinite(at) && at > 0 ? new Date(at).toISOString() : "");
const tick = (s) => `\`${String(s).replace(/`/g, "'")}\``;

function roleLabel(m, sourceCli) {
  if (m.role === "user") return "User";
  if (m.role === "queen") return "Queen Bee";
  if (m.role === "worker") return oneLine(m.meta?.modelLabel || m.meta?.model || (m.meta?.providerId ? `Worker (${m.meta.providerId})` : "Worker"), 80);
  if (m.role === "assistant") return m.meta?.imported ? (SOURCE_LABEL[sourceCli] || "Assistant") : "Assistant";
  return "Hivemind";
}

function attachmentLines(m, dataDir) {
  const out = [];
  for (const a of Array.isArray(m.meta?.attachments) ? m.meta.attachments.slice(0, 20) : []) {
    if (!a || typeof a !== "object") continue;
    let p = typeof a.path === "string" && !/[\0\r\n]/.test(a.path) ? a.path : "";
    const um = typeof a.url === "string" ? /^\/api\/attachments\/([\w-]{1,80}\.(?:png|jpg|gif|webp))$/.exec(a.url) : null;
    if (!p && um && dataDir) p = path.join(dataDir, "attachments", um[1]);
    const name = oneLine(a.name || (p ? p.split(/[\\/]/).pop() : "attachment"), 120);
    out.push(p ? `${name} (${tick(p)})` : name);
  }
  const nh = m.meta?.notesHandoff;
  if (nh && typeof nh.path === "string") out.push(`notes.md (${tick(nh.path)})`);
  return out;
}

const CP_ACTION = { A: "created", D: "deleted" };
/** fileChanges of a message (imported card data) + the files of its linked checkpoint, deduped by path. */
function fileChangeList(m, thread, extraCheckpoints = []) {
  const map = new Map();
  for (const c of Array.isArray(m.meta?.fileChanges) ? m.meta.fileChanges : []) {
    if (!c || typeof c.path !== "string" || !c.path || /[\0\r\n]/.test(c.path)) continue;
    map.set(c.path, { path: c.path, action: ["created", "edited", "deleted"].includes(c.action) ? c.action : "edited", added: Number.isFinite(c.added) ? c.added : null, removed: Number.isFinite(c.removed) ? c.removed : null });
  }
  const cps = Array.isArray(thread?.checkpoints) ? thread.checkpoints : [];
  for (const id of [m.meta?.checkpoint?.id, ...extraCheckpoints].filter(Boolean)) {
    const cp = cps.find((c) => c?.checkpointId === id);
    for (const f of Array.isArray(cp?.files) ? cp.files : []) {
      if (!f || typeof f.path !== "string" || !f.path || /[\0\r\n]/.test(f.path) || map.has(f.path)) continue;
      map.set(f.path, { path: f.path, action: CP_ACTION[f.status] || "edited", added: null, removed: null });
    }
  }
  return [...map.values()].slice(0, FILES_MAX);
}

/**
 * Pure: the turns a handoff lists. Imported threads -> ONLY Hivemind-origin turns; native threads -> every turn.
 * A "This turn changed N file(s)" checkpoint note folds into the turn before it. Newest HANDOFF_MAX_TURNS kept.
 * Returns [{ msg, checkpoints: [extra checkpoint ids] }].
 */
export function selectHandoffTurns(thread, messages) {
  const imported = Boolean(thread?.importedKey);
  const list = (Array.isArray(messages) ? messages : []).filter((m) => m && typeof m === "object" && (!imported || isLocalTurn(m)));
  const turns = [];
  for (const m of list) {
    const cpNote = m.role === "system" && m.meta?.checkpoint?.id && !m.meta.checkpoint.undo;
    if (cpNote && turns.length) { turns[turns.length - 1].checkpoints.push(m.meta.checkpoint.id); continue; }
    turns.push({ msg: m, checkpoints: [] });
  }
  return turns.slice(-HANDOFF_MAX_TURNS);
}

function turnBlock(n, { msg: m, checkpoints }, ctx) {
  const lines = [`### ${n}. ${roleLabel(m, ctx.sourceCli)}${iso(m.at) ? ` · ${iso(m.at)}` : ""}`, ""];
  let text = String(m.text ?? "").replace(/\r\n/g, "\n").trim();
  if (text.length > HANDOFF_TEXT_MAX) text = `${text.slice(0, HANDOFF_TEXT_MAX)}\n\n… (message truncated, ${text.length - HANDOFF_TEXT_MAX} more characters)`;
  lines.push(text || "_(no text)_", "");
  const atts = attachmentLines(m, ctx.dataDir);
  if (atts.length) lines.push("**Attachments:**", ...atts.map((a) => `- ${a}`), "");
  const files = fileChangeList(m, ctx.thread, checkpoints);
  if (files.length) {
    lines.push("**File changes:**");
    for (const f of files) {
      const counts = f.added != null || f.removed != null ? ` (+${f.added ?? 0} / -${f.removed ?? 0})` : "";
      lines.push(`- ${tick(f.path)} ${f.action}${counts}`);
    }
    lines.push("");
  }
  const steps = (Array.isArray(m.meta?.steps) ? m.meta.steps : []).filter((s) => s && typeof s === "object");
  if (steps.length) {
    lines.push("**Steps:**");
    for (const s of steps.slice(-STEP_MAX)) {
      const sum = oneLine(s.summary, 160);
      lines.push(`- ${oneLine(s.name || s.kind || "tool", 60)}${sum ? `: ${sum}` : ""}`);
    }
    if (steps.length > STEP_MAX) lines.push(`- … ${steps.length - STEP_MAX} earlier step(s)`);
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * Pure: the handoff markdown of a thread. Returns { markdown, newTurnsCount }.
 * opts: { projectPath, dataDir, now }.
 */
export function buildHandoffMarkdown(thread, messages, { projectPath = null, dataDir = null, now = Date.now() } = {}) {
  const { sourceCli, externalId } = handoffSource(thread);
  const imported = Boolean(thread?.importedKey);
  const turns = selectHandoffTurns(thread, messages);
  const src = SOURCE_LABEL[sourceCli] || sourceCli;
  const head = [
    `# Hivemind Desktop Catch-Up: ${oneLine(thread?.title || "Untitled", 200) || "Untitled"}`, "",
    `- **Thread ID:** ${tick(thread?.id || "")}`,
    imported ? `- **Source:** ${src}${externalId ? ` (original conversation ${tick(oneLine(externalId, 200))})` : ""}` : "- **Source:** Hivemind Desktop (native thread)",
    ...(projectPath ? [`- **Project:** ${tick(oneLine(projectPath, 1024))}`] : []),
    `- **Updated:** ${new Date(now).toISOString()}`,
    `- **New Hivemind turns:** ${turns.length}`, "",
    imported
      ? `> These are ONLY the turns that happened inside Hivemind Desktop after this chat was imported from ${src}. The earlier history is already in the original conversation. Read them to catch up, then continue from here.`
      : "> The recent turns of this Hivemind Desktop thread. Read them to catch up, then continue from here.",
    "", "---", "",
  ].join("\n");
  // newest-first under the byte budget, then back into chronological order
  const ctx = { sourceCli, dataDir, thread };
  const blocks = [];
  let bytes = Buffer.byteLength(head) + 200;
  for (let i = turns.length - 1; i >= 0; i--) {
    const b = turnBlock(i + 1, turns[i], ctx);
    const sz = Buffer.byteLength(b) + 1;
    if (blocks.length && bytes + sz > HANDOFF_MAX_BYTES) break;
    blocks.unshift(b); bytes += sz;
  }
  const omitted = turns.length - blocks.length;
  const body = turns.length
    ? `${omitted > 0 ? `_${omitted} earlier turn(s) omitted to keep this file small._\n\n` : ""}${blocks.join("\n")}`
    : "_No new turns inside Hivemind Desktop yet._\n";
  return { markdown: `${head}## Turns\n\n${body}`, newTurnsCount: turns.length };
}

/** Lenient read of <dataDir>/handoff/latest.json (array of records). */
export function readHandoffIndex(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, HANDOFF_DIR, HANDOFF_INDEX_FILE), "utf8"));
    return Array.isArray(j) ? j.filter((r) => r && typeof r === "object" && typeof r.threadId === "string") : [];
  } catch { return []; }
}

/**
 * Write (or refresh) a thread's handoff file + the latest.json index. Throws on unknown thread / write failure.
 * Returns { ok, path, newTurnsCount, updatedAt, record }.
 */
export function writeHandoff(store, threadId, { now = Date.now() } = {}) {
  const t = store.getThread(threadId);
  if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
  const dataDir = store.dataDir;
  const file = handoffPath(dataDir, t);
  const proj = t.projectId ? store.getProject(t.projectId) : null;
  const projectPath = proj?.path || (typeof t.importedCwd === "string" ? t.importedCwd : null);
  const { markdown, newTurnsCount } = buildHandoffMarkdown(t, store.getMessages(t.id), { projectPath, dataDir, now });
  writeFileAtomic(file, markdown);
  const updatedAt = new Date(now).toISOString();
  const { sourceCli, externalId } = handoffSource(t);
  const record = { threadId: t.id, title: oneLine(t.title || "Untitled", 200), sourceCli, externalId, path: file, newTurnsCount, updatedAt };
  const index = [record, ...readHandoffIndex(dataDir).filter((r) => r.threadId !== t.id && r.path !== file)].slice(0, HANDOFF_INDEX_MAX);
  writeFileAtomic(path.join(path.dirname(file), HANDOFF_INDEX_FILE), JSON.stringify(index, null, 2));
  return { ok: true, path: file, newTurnsCount, updatedAt, record };
}

/**
 * Best-effort cleanup when a thread is deleted: removes its handoff/<id>.md (and any file its latest.json records
 * point to, only when directly inside <dataDir>/handoff/) plus its latest.json entries. Never throws.
 * Returns { removedFiles, removedRecords }.
 */
export function removeHandoff(dataDir, t) {
  const out = { removedFiles: 0, removedRecords: 0 };
  if (!dataDir || !t?.id) return out;
  try {
    const dir = path.resolve(dataDir, HANDOFF_DIR);
    if (!fs.existsSync(dir)) return out;
    const index = readHandoffIndex(dataDir);
    const mine = index.filter((r) => r.threadId === t.id);
    const files = new Set();
    try { files.add(handoffPath(dataDir, t)); } catch { /* unsafe id: nothing to remove */ }
    for (const r of mine) {
      if (typeof r.path !== "string") continue;
      const p = path.resolve(r.path);
      if (path.dirname(p) === dir && /.md$/i.test(p)) files.add(p);
    }
    for (const p of files) {
      try { if (fs.existsSync(p)) { fs.unlinkSync(p); out.removedFiles++; } } catch { /* locked / gone */ }
    }
    if (mine.length) {
      try {
        writeFileAtomic(path.join(dir, HANDOFF_INDEX_FILE), JSON.stringify(index.filter((r) => r.threadId !== t.id), null, 2));
        out.removedRecords = mine.length;
      } catch { /* advisory index: left as is */ }
    }
  } catch { /* best-effort */ }
  return out;
}

/** The one-line instruction a user pastes into Antigravity. */
export const handoffPrompt = (p) => `Catch up on what we worked on in Hivemind Desktop by reading: ${p}`;

/** Should adding `msg` to `thread` refresh its handoff automatically? (a local turn on an Antigravity import) */
export const shouldAutoHandoff = (thread, msg) => Boolean(thread?.importedKey) && isAntigravityThread(thread) && isLocalTurn(msg);
