// 1-click CLI chat import: read-only scanners for Claude Code, Codex CLI and Antigravity session logs.
// Zero external dependencies; the home folder is injectable so tests run against mocked session files only.
// Nothing here ever writes to a CLI's own files.
//
// v1.2.3 chat-import fix (schema-driven, works for every install - nothing user-specific is hard-coded):
//  - streaming line reader (fs.createReadStream -> optional zlib zstd -> line splitter): no whole-file size cap, so 1 GB
//    Claude logs and 280 MB compressed Codex rollouts import fine; only the newest MAX_MESSAGES turns are kept.
//  - head-only classification BEFORE ranking / capping, capped PER SOURCE: headless worker runs (Claude `sdk-*`
//    entrypoints, `codex exec`), sub-agents (Antigravity children, Claude sidechains, Codex sub-agent threads),
//    scheduled runs and released (deleted) Claude sessions are hidden by default and only counted.
//  - real titles: Antigravity annotations/<id>.pbtxt, Claude custom-title lines / <sid>/custom-title.json /
//    sessions-index.json, Codex session_index.jsonl; fallback = first cleaned user message.
//  - real per-message timestamps + structured `steps` (tool calls / commands / edits / thinking / sub-agents),
//    `attachments` (uploaded images / files) and `durationMs` ("Worked for ...") on each message.
//  - importChatIntoStore NEVER creates projects: a chat joins an existing project only when its cwd is inside it.
//
// Owns: finding, classifying and reading the chat logs of other CLIs, and turning one log into Hivemind messages.
// Does NOT own: watching the folders (live_sync.mjs), storing threads (state_store.mjs), the Import dialog (chat_import_modal.js).
// Data flow: folders -> candidate files -> kind from the head -> streamed lines -> Turns -> messages -> one thread in the store.
// Partners: index.mjs (import routes, first-run import), live_sync.mjs (same parsers, new turns only), state_store.mjs (keeps the thread).
// Rules: V2M-07, DAT-10 (reused pictures count as fresh), DAT-04. A CLI's own files are only ever read.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { StringDecoder } from "node:string_decoder";
import crypto from "node:crypto";
import { cleanUserTurn, cleanUserText, attachmentFromPath, extractVisualizations, vizTitleFromPath } from "../web/import_text.js";

export { cleanUserText, cleanUserTurn, extractVisualizations };

// ==== Sources, limits and folders ====
/** Live-Folder-Sync-capable sources (Claude Code, Codex, Antigravity). */
export const IMPORT_SOURCES = Object.freeze(["claude", "codex", "antigravity"]);
/** v2.4 Wave C3: the other installer CLIs, imported read-only through the 1-click Import list. */
export const EXTRA_IMPORT_SOURCES = Object.freeze(["qwen", "copilot", "aider", "opencode"]);
/** Every importable source (all 7 installer CLIs). */
export const ALL_IMPORT_SOURCES = Object.freeze([...IMPORT_SOURCES, ...EXTRA_IMPORT_SOURCES]);
export const SOURCE_LABEL = Object.freeze({ claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", qwen: "Qwen Code", copilot: "GitHub Copilot CLI", aider: "Aider", opencode: "OpenCode" });
export const CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** zstd streaming decompression is in node:zlib from Node 22.15 / 23.8 on. */
export const ZSTD_SUPPORTED = typeof zlib.createZstdDecompress === "function";
export const ZSTD_NOTE = "Requires Node 22.15+ to read compressed Codex logs";
/** Newest turns kept per imported thread (state.json holds every message inline and is rewritten on each message). */
export const MAX_MESSAGES = 500;
export const OMITTED_NOTICE = (n) => `Earlier turns omitted (showing newest ${n})`;
/** Hidden-run kinds (never auto-imported; listed only with ?all=1). */
export const HIDDEN_KINDS = Object.freeze(["headless", "subagent", "scheduled", "released", "hivemind"]);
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
    // v2.4 Wave C3 (first default folder of each; extraImportRoots() lists every one)
    qwen: path.join(homeDir, ".qwen"),
    copilot: path.join(homeDir, ".copilot"),
    aider: homeDir,
    opencode: path.join(homeDir, ".local", "share", "opencode"),
  };
}

/**
 * v2.4 Wave C3: default read-only folders of the 4 extra CLIs. Aider keeps `.aider.chat.history.md` in each project
 * folder (plus the home folder), so `projectDirs` (the user's registered / active project folders) are scanned too.
 */
export function extraImportRoots(homeDir = os.homedir(), { projectDirs = [] } = {}) {
  const projects = [];
  for (const d of Array.isArray(projectDirs) ? projectDirs : []) {
    const c = cleanImportDir(d);
    if (c && !projects.some((x) => x.toLowerCase() === c.toLowerCase()) && c.toLowerCase() !== path.resolve(homeDir).toLowerCase()) projects.push(c);
  }
  return {
    qwen: [path.join(homeDir, ".qwen")],
    copilot: [path.join(homeDir, ".copilot"), path.join(homeDir, ".config", "github-copilot")],
    aider: [homeDir, ...projects.slice(0, 200)],
    opencode: [path.join(homeDir, ".local", "share", "opencode"), path.join(homeDir, ".opencode")],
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
export function importRootLists(homeDir = os.homedir(), extraDirs = {}, { projectDirs = [] } = {}) {
  const base = importRoots(homeDir);
  const out = {};
  for (const s of IMPORT_SOURCES) {
    const list = [base[s]];
    const extra = cleanImportDir(extraDirs?.[s]);
    if (extra && !list.some((d) => path.resolve(d).toLowerCase() === path.resolve(extra).toLowerCase()))
      list.push(extra);
    out[s] = list;
  }
  Object.assign(out, extraImportRoots(homeDir, { projectDirs })); // v2.4 Wave C3
  return out;
}

// ==== Safe file helpers — a locked file is not an empty one ====
/** v1.2.26 audit R3: transient file-system error codes (a locked / busy file or folder that will be readable later). */
export const TRANSIENT_FS_CODES = Object.freeze(["EBUSY", "EPERM", "EACCES", "EMFILE", "ENFILE", "EIO", "EAGAIN"]);
export const isTransientFsError = (e) => Boolean(e && TRANSIENT_FS_CODES.includes(e.code));
const safeStat = (p) => { try { return fs.statSync(p); } catch { return null; } };
const listDir = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
const readText = (p, max = 1024 * 1024) => { try { const st = fs.statSync(p); if (!st.isFile() || st.size > max) return null; return fs.readFileSync(p, "utf8"); } catch { return null; } };
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
const isZst = (f) => /\.zst$/i.test(f);

// ==== Streaming reader — any size, plain or compressed, line by line ====

/** v1.2.26 audit R2: longest single JSONL line ever buffered (UTF-16 chars); longer lines are skipped, never held. */
export const LINE_MAX_CHARS = 128 * 1024 * 1024;

/**
 * Async line iterator over a (possibly zstd-compressed) log: fs.createReadStream -> zlib.createZstdDecompress() ->
 * newline splitter. Never loads the whole file. Throws a clean error for .zst files on a Node without zstd.
 * v1.2.26 audit R2: readline buffered a whole line however long it was, so a log with one giant / newline-free run (a
 * NUL-filled file left by a crash, a corrupt rollout) grew a single string past V8's ~512 MB limit and threw
 * "Invalid string length" from inside readline's 'data' handler: an UNCAUGHT exception that killed the server. Any line
 * over `maxLine` chars is now dropped while it streams by (the lines around it survive). A UTF-8 BOM on the first line
 * is stripped (it made JSON.parse reject the whole first record) and so is a CRLF's "\r".
 */
export async function* streamLines(file, { zstd = ZSTD_SUPPORTED, maxLine = LINE_MAX_CHARS } = {}) {
  if (isZst(file) && (!zstd || !ZSTD_SUPPORTED)) throw Object.assign(new Error(ZSTD_NOTE), { status: 422, code: "ZSTD_UNSUPPORTED" });
  const cap = Math.max(1, Number(maxLine) || LINE_MAX_CHARS);
  const input = fs.createReadStream(file);
  let src = input;
  if (isZst(file)) {
    src = zlib.createZstdDecompress();
    input.on("error", (e) => src.destroy(e));
    input.pipe(src);
  }
  const dec = new StringDecoder("utf8");
  let buf = "";
  let skipping = false;
  let first = true;
  const done = (s) => {
    if (first) {
      first = false;
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    }
    return s.endsWith("\r") ? s.slice(0, -1) : s;
  };
  /** Complete lines of one decoded piece (the unterminated rest stays in buf unless it is already over the cap). */
  const split = (s) => {
    const out = [];
    let at = 0;
    while (at < s.length) {
      const nl = s.indexOf("\n", at);
      const end = nl < 0 ? s.length : nl;
      if (!skipping) {
        if (buf.length + (end - at) > cap) {
          skipping = true;
          buf = "";
        } // oversized: drop it, keep streaming
        else buf = buf ? buf + s.slice(at, end) : s.slice(at, end);
      }
      if (nl < 0) break;
      if (skipping) {
        skipping = false;
        first = false;
      } else out.push(done(buf));
      buf = "";
      at = nl + 1;
    }
    return out;
  };
  try {
    for await (const chunk of src) for (const line of split(dec.write(chunk))) yield line;
    for (const line of split(dec.end())) yield line;
    if (!skipping && buf) yield done(buf);
  } finally {
    input.destroy();
    if (src !== input) src.destroy();
  }
}

/** First `bytes` bytes of a log (decompressed for .zst) as text; "" when unreadable. */
export async function readHead(file, bytes = 64 * 1024, { zstd = ZSTD_SUPPORTED, throwTransient = false } = {}) {
  if (!isZst(file)) {
    let fd = null;
    try {
      fd = await fs.promises.open(file, "r");
      const buf = Buffer.alloc(bytes);
      const { bytesRead } = await fd.read(buf, 0, bytes, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } catch (e) {
      // v1.2.26 audit R3: Live Sync must not file a locked log as "empty" (its fingerprint would stick until it changes)
      if (throwTransient && isTransientFsError(e)) throw e;
      return "";
    } finally { try { await fd?.close(); } catch { /* ignore */ } }
  }
  if (!zstd || !ZSTD_SUPPORTED) return "";
  return new Promise((resolve) => {
    const chunks = [];
    let n = 0;
    let done = false;
    const input = fs.createReadStream(file);
    const dec = zlib.createZstdDecompress();
    const finish = () => {
      if (done) return;
      done = true;
      input.destroy();
      dec.destroy();
      resolve(Buffer.concat(chunks).subarray(0, bytes).toString("utf8"));
    };
    dec.on("data", (c) => {
      chunks.push(c);
      n += c.length;
      if (n >= bytes) finish();
    });
    dec.on("end", finish);
    dec.on("error", finish);
    input.on("error", finish);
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

// v1.2.26 audit R2: a UTF-8 BOM ahead of the first record (head reads, session_index.jsonl) made JSON.parse throw, so the
// record was silently lost - for Codex that is session_meta (cwd -> project) and for Claude the opening user turn.
const parseJsonLine = (line) => { try { const s = typeof line === "string" && line.charCodeAt(0) === 0xfeff ? line.slice(1) : line; const j = JSON.parse(s); return j && typeof j === "object" ? j : null; } catch { return null; } };
const completeLines = (text) => {
  const i = text.lastIndexOf("\n");
  return (i < 0 ? [] : text.slice(0, i).split("\n"));
};
const jsonStr = (s) => { try { return JSON.parse(`"${s}"`); } catch { return s; } };
const firstField = (text, key) => {
  const m = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  return m ? jsonStr(m[1]) : null;
};

// ==== Content helpers — text, times and system lines ====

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

export const tsOf = (v) => {
  const n = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v || "");
  return Number.isFinite(n) && n > 0 ? n : null;
};
/** User turns that are tool / harness noise, never something the person typed. */
export const SYSTEMISH = /^\s*<(?:environment_context|user_instructions|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|user-prompt-submit-hook|turn_aborted|external_browser_tabs|external_codex_apps_[\w-]*|task-notification|scheduled-task|permissions instructions)[\s>]|^\s*# AGENTS\.md (?:instructions|in\b)|^Caveat: The messages below were generated|^\[Request interrupted by user/;
// ==== Our own runs — recognised by their first prompt and kept out ====
// ---------------------------------------------------------------- v1.2.15 Hivemind's own CLI runs (never imported)
// Queen Bee, worker bees and Direct chats run claude.exe / codex, which write their own session logs into the very
// folders Live Folder Sync watches. Those runs are Hivemind-internal: their prompts (the Queen context frame, worker
// briefs, Direct handoffs) and the Queen's raw structured protocol replies must never become visible chat turns.
export const HMD_QUEEN_CONTEXT_HEAD = "# Hivemind Desktop — Queen Bee context";
const HMD_TASK_TYPES = "code|fix|build|test|read_heavy|web_research|summarize|boilerplate|scout|read|audit";
const HMD_INTERNAL_PROMPT_RES = [
  /^#\s*Hivemind Desktop\s*[—-]+\s*Queen Bee context/, // Queen context frame (fresh, resumed and review turns)
  new RegExp(`^(?:Project: [^\\n]{1,1200}\\n)?(?:Isolated git worktree: [^\\n]{1,1200}\\n)?Task type: (?:${HMD_TASK_TYPES})\\s*$`, "m"), // worker bee brief
  /^You are [^\n]{1,120}, chatting directly with the user in Hivemind Desktop \(Direct model chat/, // Direct chat handoff
];
const protoMarker = (name) => new RegExp(`^\\s*(?:#+\\s*)?\\**${name}\\**\\s*:`, "m");
const PROTO_PLAN = protoMarker("DISPATCH_PLAN");
const PROTO_OPS = protoMarker("PLANNED_OPS");
/** A user turn that is really a Hivemind-internal prompt (Queen context frame, worker brief, Direct handoff). */
export function isHivemindInternalPrompt(text) {
  const t = String(text ?? "").replace(/^\uFEFF/, "").trimStart();
  if (!t) return false;
  if (HMD_INTERNAL_PROMPT_RES[0].test(t) || HMD_INTERNAL_PROMPT_RES[2].test(t)) return true;
  const head = t.slice(0, 2600);
  const m = HMD_INTERNAL_PROMPT_RES[1].exec(head);
  return Boolean(m) && m.index === 0;
}
/** v1.2.15: the message itself STARTS with REPLY_TO_USER: (a raw Queen Bee reply, possibly partial / stopped). */
const PROTO_REPLY_START = /^\s*(?:#+\s*)?\**REPLY_TO_USER\**\s*:/;
export function startsWithProtocolReply(text) {
  return PROTO_REPLY_START.test(String(text ?? "").replace(/^\uFEFF/, ""));
}
/**
 * A raw Queen Bee structured reply: the message starts with REPLY_TO_USER: and also has a DISPATCH_PLAN: and / or
 * PLANNED_OPS: section. A real chat that merely quotes those markers mid-explanation is never matched.
 */
export function isHivemindProtocolReply(text) {
  const t = String(text ?? "").replace(/^\uFEFF/, "");
  return PROTO_REPLY_START.test(t) && (PROTO_PLAN.test(t) || PROTO_OPS.test(t));
}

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
  if (typeof a === "string") {
    const j = parseJsonLine(a);
    if (j) a = j; else return clip(a);
  }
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

// ==== Pictures, file changes and visualizations ====

/** Largest pasted image copied out of a CLI log (decoded bytes). */
export const IMPORT_IMAGE_MAX = 10 * 1024 * 1024;
/** Longest base64 string ever kept / decoded (10 MB decoded is ~13.4 M chars; +1 M of slack for line breaks): bigger
 *  pasted images are dropped during transcript parsing, before they are copied, retained or buffered. */
export const IMPORT_IMAGE_B64_MAX = Math.ceil((IMPORT_IMAGE_MAX * 4) / 3) + 4 + 1024 * 1024;
const IMAGE_EXT = Object.freeze({ "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" });
/** Real image type from the file's magic bytes (PNG / JPEG / GIF / WebP), else null. Declared types are never trusted. */
export function imageMagicType(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}
/** "data:image/png;base64,AAAA" -> the base64 body ("" when it is not a base64 image data URL). */
export const dataUrlBase64 = (u) => {
  const m = /^data:image\/[a-z0-9.+-]{1,20};base64,/i.exec(typeof u === "string" ? u.slice(0, 64) : "");
  if (!m || u.length - m[0].length > IMPORT_IMAGE_B64_MAX) return ""; // oversized: never copied
  return u.slice(m[0].length);
};
/** Imported-image file names written by saveImportedImage (imp_<sha256_16>.<ext>). */
export const isImportedImageFile = (f) => /^imp_[0-9a-f]{16}\.(?:png|jpg|gif|webp)$/.test(String(f || ""));

/**
 * Decode one base64 image pasted into a CLI chat and store it as <attachmentsDir>/imp_<sha256_16>.<ext>. Validates the
 * real file type by magic bytes (PNG / JPEG / GIF / WebP only) and the size (<= 10 MB). Deduped by content hash: the
 * same picture imported twice is one file, written once. Returns { name, kind: "image", url } or null when unusable.
 */
export function saveImportedImage(attachmentsDir, b64, { name = "Image" } = {}) {
  if (!attachmentsDir || typeof b64 !== "string") return null;
  const limit = Math.ceil((IMPORT_IMAGE_MAX * 4) / 3) + 4;
  if (b64.length > IMPORT_IMAGE_B64_MAX) return null; // far too big even with line breaks: never decoded
  const clean = b64.replace(/\s+/g, "");
  if (!clean || clean.length > limit || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  const buf = Buffer.from(clean, "base64");
  if (!buf.length || buf.length > IMPORT_IMAGE_MAX) return null;
  const ext = IMAGE_EXT[imageMagicType(buf)];
  if (!ext) return null;
  const file = `imp_${crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16)}.${ext}`;
  const full = path.join(attachmentsDir, file);
  const st = safeStat(full);
  if (!(st?.isFile() && st.size === buf.length)) {
    try {
      fs.mkdirSync(attachmentsDir, { recursive: true });
      const tmp = `${full}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(tmp, buf);
      try {
        fs.renameSync(tmp, full);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        if (!safeStat(full)?.isFile()) throw e;
      }
    } catch { return null; }
  } else {
    // v2.4.3 (DAT-10): a reused content-addressed imp_<hash> file is touched so attachment GC sees it as fresh
    try { const t = new Date(); fs.utimesSync(full, t, t); } catch { /* best effort */ }
  }
  return { name: clip(name, 200) || "Image", kind: "image", url: `/api/attachments/${file}` };
}
/** Pending pasted image: decoded + saved when the chat is finished, so turns dropped by the cap never write files. */
/**
 * v2.4.2 R2-M15: aggregate cap on pasted-image base64 held in RAM while ONE log streams by (all of a parser's Turns
 * views share it). Past the cap an image stays a name-only placeholder instead of growing the heap without bound;
 * messages trimmed out of the ring buffer give their bytes back.
 */
export const PENDING_IMAGE_RAM_MAX = 32 * 1024 * 1024;
export const pendingImage = (b64, name, keep) => ({ kind: "image", path: null, name, ...(keep && typeof b64 === "string" && b64 && b64.length <= IMPORT_IMAGE_B64_MAX ? { _img: b64 } : {}) });

const splitLines = (s) => {
  const t = String(s ?? "").replace(/\r\n?/g, "\n");
  if (!t) return [];
  const l = t.split("\n");
  if (l[l.length - 1] === "") l.pop();
  return l;
};
/** Line counts of a text replacement (common leading / trailing lines are unchanged): { added, removed }. */
export function diffCounts(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  return { added: b.length - p - s, removed: a.length - p - s };
}
/** +/- line counts of a unified diff / apply_patch body (file headers excluded). */
export function patchCounts(text) {
  let added = 0;
  let removed = 0;
  for (const l of splitLines(text)) {
    if (l.startsWith("+++") || l.startsWith("---") || l.startsWith("***")) continue;
    if (l.startsWith("+")) added++; else if (l.startsWith("-")) removed++;
  }
  return { added, removed };
}
/** Claude Code structuredPatch hunks ([{ lines: ["+x", "-y", " z"] }]) -> { added, removed }. */
export function structuredPatchCounts(hunks) {
  let added = 0;
  let removed = 0;
  for (const h of Array.isArray(hunks) ? hunks : []) for (const l of Array.isArray(h?.lines) ? h.lines : []) {
    if (typeof l !== "string") continue;
    if (l.startsWith("+")) added++; else if (l.startsWith("-")) removed++;
  }
  return { added, removed };
}
const baseNameOf = (p) => String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || String(p || "");
const mkChange = (p, action, added, removed) => {
  const fp = typeof p === "string" ? p.trim() : "";
  if (!fp || fp.length > 2048 || /[\0\r\n]/.test(fp)) return null;
  return { path: fp, name: baseNameOf(fp).slice(0, 200), action, added: Math.max(0, added | 0), removed: Math.max(0, removed | 0) };
};
export const CLAUDE_FILE_TOOLS = Object.freeze(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
/** One Claude Code file tool call (Write / Edit / MultiEdit / NotebookEdit) -> provisional file change (or null). */
export function claudeFileChange(name, input) {
  const a = input && typeof input === "object" ? input : {};
  if (name === "Write") return mkChange(a.file_path, "created", splitLines(a.content).length, 0);
  if (name === "Edit") {
    const d = diffCounts(a.old_string, a.new_string);
    return mkChange(a.file_path, "edited", d.added, d.removed);
  }
  if (name === "MultiEdit") {
    let added = 0;
    let removed = 0;
    for (const e of Array.isArray(a.edits) ? a.edits.slice(0, 500) : []) {
      const d = diffCounts(e?.old_string, e?.new_string);
      added += d.added;
      removed += d.removed;
    }
    return mkChange(a.file_path, "edited", added, removed);
  }
  if (name === "NotebookEdit") {
    const src = splitLines(a.new_source).length;
    if (a.edit_mode === "delete") return mkChange(a.notebook_path, "edited", 0, 1);
    return mkChange(a.notebook_path, "edited", src, 0);
  }
  return null;
}
/** Refine a Claude file change from its tool result (toolUseResult: type create / update + structuredPatch hunks). */
function refineClaudeChange(fc, r) {
  if (!fc || !r || typeof r !== "object") return;
  if (r.type === "create") fc.action = "created";
  else if (r.type === "update" || typeof r.oldString === "string") fc.action = "edited";
  if (Array.isArray(r.structuredPatch) && r.structuredPatch.length)
    Object.assign(fc, structuredPatchCounts(r.structuredPatch));
  else if (r.type === "create" && typeof r.content === "string") {
    fc.added = splitLines(r.content).length;
    fc.removed = 0;
  }
}
/** Codex apply_patch body -> [{ path, name, action, added, removed }] per "*** Add / Update / Delete File:" section. */
export function applyPatchChanges(input) {
  const out = [];
  let cur = null;
  let curLines = [];
  const done = () => {
    if (cur) {
      const d = cur.action === "deleted" ? { added: 0, removed: 0 } : patchCounts(curLines.join("\n"));
      const c = mkChange(cur.path, cur.action, d.added, d.removed);
      if (c) out.push(c);
    }
    cur = null;
    curLines = [];
  };
  for (const l of splitLines(input)) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l);
    if (m) {
      done();
      cur = { path: m[2].trim(), action: m[1] === "Add" ? "created" : m[1] === "Delete" ? "deleted" : "edited" };
      continue;
    }
    if (/^\*\*\* (?:Begin|End) Patch|^\*\*\* Move to:/.test(l)) continue;
    if (cur) curLines.push(l);
  }
  done();
  return out.slice(0, 50);
}
/** Codex FileChange item changes ({ <path>: { type: add | update | delete, content | unified_diff } }) -> file changes. */
export function codexItemChanges(changes) {
  const out = [];
  for (const [p, v] of Object.entries(changes && typeof changes === "object" ? changes : {}).slice(0, 50)) {
    let c = null;
    if (v?.type === "add") c = mkChange(p, "created", splitLines(v.content).length, 0);
    else if (v?.type === "delete") c = mkChange(p, "deleted", 0, splitLines(v.content).length);
    else {
      const d = patchCounts(v?.unified_diff || "");
      c = mkChange(typeof v?.move_path === "string" && v.move_path ? v.move_path : p, "edited", d.added, d.removed);
    }
    if (c) out.push(c);
  }
  return out;
}
/** Merge one turn's file changes by path (a create stays "created"; a file deleted last is "deleted"; lines summed). */
export function mergeFileChanges(list) {
  const by = new Map();
  for (const c of list) {
    if (!c) continue;
    const k = c.path.replace(/\\/g, "/").toLowerCase();
    const prev = by.get(k);
    if (!prev) {
      by.set(k, { path: c.path, name: c.name, action: c.action, added: c.added, removed: c.removed });
      continue;
    }
    prev.added += c.added;
    prev.removed += c.removed;
    if (c.action === "deleted") prev.action = "deleted"; else if (prev.action === "deleted") prev.action = c.action;
  }
  return [...by.values()].slice(0, 50);
}
const VIZ_READ_MAX = 512 * 1024;
/** Title of a visualization file (its chart "title", else <title>), read-only; null when unreadable. */
export function vizFileTitle(p) {
  // v1.2.26 audit R2: the path comes from the imported transcript's text (a model-written viz marker). cleanVizPath only
  // refuses a leading "\\", so "//host/share/x.html" and "/\host\share\x.html" reached this synchronous stat at import
  // time: an outbound SMB connection (NTLM credential leak) that can also block the event loop for the network timeout.
  if (typeof p !== "string" || /^[\\/]{2}/.test(p.trim())) return null;
  const st = safeStat(p);
  if (!st?.isFile() || st.size > VIZ_READ_MAX) return null;
  let text = "";
  try { text = fs.readFileSync(p, "utf8"); } catch { return null; }
  const m = /"title"\s*:\s*"((?:[^"\\]|\\.){1,200})"/.exec(text) || /<title>([^<]{1,200})<\/title>/i.exec(text);
  return m ? clip(jsonStr(m[1]), 120) || null : null;
}
/** Work steps end a stretch of progress narration; bookkeeping calls (plan updates, wrap-up, tool search) do not. */
const BOOKKEEPING_TOOL = /^(?:mcp__ccd_turn__\w+|TodoWrite|ToolSearch|update_plan)$/i;
const NOTE_TEXT = 1000;

// ==== Turn builder — one per log, shared by every parser ====

/**
 * Collects messages while a log streams by: merges consecutive assistant fragments, hangs pending tool steps on the
 * assistant reply they belong to, tracks per-turn durations and keeps only the newest `max` messages (ring buffer).
 */
class Turns {
  /**
   * v1.2.7 options: narrate = assistant text written BEFORE a work tool call in the same turn is progress narration
   * (kept as a "note" step in the collapsible activity list, not the reply); attachmentsDir = where pasted images are
   * saved when the chat is finished (null = placeholders only, e.g. while listing).
   */
  constructor(max = MAX_MESSAGES, { narrate = false, attachmentsDir = null, imageBudget = null } = {}) {
    this.max = Math.max(1, max);
    this.msgs = [];
    this.dropped = 0;
    this.total = 0;
    this.lastAt = null;
    this.turnStart = null;
    this.pending = [];
    this.byId = new Map();
    this.queue = [];
    this.turnHasAssistant = false;
    this.firstUser = null;
    this.narrate = Boolean(narrate);
    this.attachmentsDir = attachmentsDir || null;
    this.textBuf = [];
    this.turnNotes = [];
    this.noteSrc = new Map();
    this.turnFiles = [];
    this.fileById = new Map();
    // v1.2.15: inside a Hivemind-internal turn (its prompt and everything the CLI answered to it are dropped)
    this.skipTurn = false;
    this.internal = 0;
    this.realUsers = 0;
    this.imgBudget = imageBudget && typeof imageBudget === "object" ? imageBudget : { left: PENDING_IMAGE_RAM_MAX };
    this.imgDropped = 0;
  }
  get keepImages() { return Boolean(this.attachmentsDir); }
  touch(at) { if (at && (!this.lastAt || at > this.lastAt)) this.lastAt = at; }
  trim() {
    if (this.msgs.length > this.max * 2) {
      const cut = this.msgs.length - this.max;
      for (const m of this.msgs.splice(0, cut)) for (const a of m.attachments || []) if (typeof a?._img === "string") this.imgBudget.left += a._img.length; // R2-M15
      this.dropped += cut;
    }
  }
  addStep(step, id = null) {
    if (!step || this.skipTurn) return null;
    // v1.2.7: text written before this work step was progress narration -> note steps, ahead of the step itself
    if (this.narrate && this.textBuf.length && step.kind !== "thinking" && step.kind !== "note" && !BOOKKEEPING_TOOL.test(step.name || ""))
      this.narrationToNotes();
    if (this.pending.length < STEP_MAX) this.pending.push(step); else this.pendingMore = (this.pendingMore || 0) + 1;
    if (id) this.byId.set(id, step);
    if (step.kind !== "thinking" && step.kind !== "note") this.queue.push(step); // only tool calls get a result line
    return step;
  }
  narrationToNotes() {
    for (const { t, at } of this.textBuf) {
      const summary = clip(extractVisualizations(t).text, NOTE_TEXT);
      if (!summary) continue;
      const note = { kind: "note", name: "Update", summary };
      this.noteSrc.set(note, { t, at });
      this.turnNotes.push(note);
      if (this.pending.length < STEP_MAX) this.pending.push(note);
    }
    this.textBuf = [];
  }
  /** Buffered text that no work step followed is the real reply. A turn that only narrated keeps its last note as reply. */
  commitText() {
    if (this.textBuf.length) {
      const buf = this.textBuf;
      this.textBuf = [];
      for (const { t, at } of buf) this.emit(t, at);
      return;
    }
    if (!this.turnHasAssistant && this.turnNotes.length) {
      const note = this.turnNotes.pop();
      const src = this.noteSrc.get(note);
      const i = this.pending.indexOf(note);
      if (i >= 0) this.pending.splice(i, 1);
      if (src) this.emit(src.t, src.at);
    }
  }
  /** v1.2.7: a file created / edited / deleted in this turn (id = tool call id, refined or dropped by its result). */
  fileChange(fc, id = null, origin = "call") {
    if (!fc || this.skipTurn) return;
    const c = { ...fc, origin };
    this.turnFiles.push(c);
    if (id) this.fileById.set(id, c);
  }
  resolveFile(id, ok, result = null) {
    const c = id ? this.fileById.get(id) : null;
    if (!c) return;
    if (!ok) {
      const i = this.turnFiles.indexOf(c);
      if (i >= 0) this.turnFiles.splice(i, 1);
      return;
    }
    refineClaudeChange(c, result);
  }
  /** End of a turn: commit the reply, then hang the turn's merged file changes on it. */
  // The order matters: the reply first, then the file changes, because they hang on the reply of the same turn.
  closeTurn() {
    if (this.narrate) this.commitText();
    if (this.turnFiles.length) {
      const events = this.turnFiles.filter((c) => c.origin === "event"); // Codex reports a patch twice: prefer its FileChange item
      const files = mergeFileChanges(events.length ? events : this.turnFiles);
      const last = this.msgs[this.msgs.length - 1];
      if (files.length && last && last.role === "assistant" && this.turnHasAssistant)
        last.fileChanges = mergeFileChanges([...(last.fileChanges || []), ...files]);
    }
    this.turnFiles = [];
    this.fileById.clear();
    this.turnNotes = [];
    this.noteSrc.clear();
  }
  resolve(id, ok) {
    const s = this.byId.get(id);
    if (s) s.status = ok ? "done" : "error";
  }
  resolveNext(status) {
    const s = this.queue.shift();
    if (s) s.status = status;
  }
  /** Pending steps with no reply text yet join the turn's last assistant message (if any). */
  flushPending() {
    if (!this.pending.length) return;
    const last = this.msgs[this.msgs.length - 1];
    if (last && last.role === "assistant" && this.turnHasAssistant)
      last.steps = [...(last.steps || []), ...this.pending].slice(0, STEP_MAX);
    this.pending = [];
    this.pendingMore = 0;
  }
  user(raw, at, extraAttachments = []) {
    const { text, attachments } = cleanUserTurn(raw);
    // v1.2.7: an image pasted inline (base64) wins over the same picture's "Files mentioned" path entry
    const embedded = new Set(extraAttachments.filter((a) => a && !a.path && a.kind === "image" && a.name).map((a) => a.name.toLowerCase()));
    const atts = attachments.filter((a) => !(a.kind === "image" && embedded.has(String(a.name).toLowerCase())));
    for (const a of extraAttachments) if (a && !atts.some((x) => x.path && x.path === a.path)) atts.push(a);
    if (!text && !atts.length) return false;
    if (text && SYSTEMISH.test(text)) return false;
    this.closeTurn();
    this.flushPending();
    // v1.2.15: a Hivemind-internal prompt starts a skipped turn (no user message, no reply, no steps)
    if (isHivemindInternalPrompt(text) || isHivemindInternalPrompt(raw)) {
      this.skipTurn = true;
      this.internal++;
      this.turnHasAssistant = false;
      this.textBuf = [];
      this.pending = [];
      this.pendingMore = 0;
      this.byId.clear();
      this.queue = [];
      return false;
    }
    this.skipTurn = false;
    this.realUsers++;
    this.touch(at);
    const m = { role: "user", text: capText(text), at: at || null };
    if (atts.length) {
      m.attachments = atts.slice(0, 20);
      for (const a of m.attachments) { // R2-M15: the aggregate pending-image RAM cap
        if (typeof a?._img !== "string") continue;
        if (a._img.length > this.imgBudget.left) {
          delete a._img;
          this.imgDropped++;
        } else this.imgBudget.left -= a._img.length;
      }
    }
    this.msgs.push(m);
    this.total++;
    if (this.firstUser == null && text) this.firstUser = text;
    this.turnStart = at || null;
    this.turnHasAssistant = false;
    this.byId.clear();
    this.queue = [];
    this.trim();
    return true;
  }
  assistant(raw, at) {
    const t = String(raw ?? "").trim();
    if (!t || this.skipTurn) return false;
    if (this.narrate) {
      this.touch(at);
      this.textBuf.push({ t, at });
      return true;
    } // decided at the next step / turn end
    return this.emit(t, at);
  }
  emit(raw, at) {
    // v1.2.7: Codex visualization markers -> structured msg.visualizations (raw marker text never reaches the chat)
    const { text: t, visualizations: viz } = extractVisualizations(String(raw ?? "").trim());
    if (!t && !viz.length) return false;
    // v1.2.15: a raw Queen Bee protocol reply is never a visible turn (Hivemind already shows the parsed reply)
    if (this.skipTurn || isHivemindProtocolReply(t)) {
      if (!this.skipTurn) this.internal++;
      this.pending = [];
      this.pendingMore = 0;
      return false;
    }
    this.touch(at);
    const last = this.msgs[this.msgs.length - 1];
    let cur;
    if (last && last.role === "assistant" && this.turnHasAssistant) {
      last.text = capText([last.text, t].filter(Boolean).join("\n\n"));
      if (this.pending.length) last.steps = [...(last.steps || []), ...this.pending].slice(0, STEP_MAX);
      if (at) last.at = at;
      cur = last;
    } else {
      cur = { role: "assistant", text: capText(t), at: at || null };
      if (this.pending.length) cur.steps = this.pending.slice(0, STEP_MAX);
      this.msgs.push(cur);
      this.total++;
      this.turnHasAssistant = true;
    }
    if (viz.length) {
      const seen = new Set((cur.visualizations || []).map((v) => v.path.toLowerCase()));
      cur.visualizations = [...(cur.visualizations || []), ...viz.filter((v) => !seen.has(v.path.toLowerCase()))].slice(0, 12);
    }
    this.pending = [];
    this.pendingMore = 0;
    if (at && this.turnStart && at >= this.turnStart && !cur.durationFixed) cur.durationMs = at - this.turnStart;
    this.trim();
    return true;
  }
  /** Explicit turn duration from the log (Codex task_complete.duration_ms, Claude turn_duration). */
  turnDuration(ms) {
    if (this.narrate) this.commitText();
    const n = Number(ms);
    const last = this.msgs[this.msgs.length - 1];
    if (Number.isFinite(n) && n > 0 && last && last.role === "assistant" && this.turnHasAssistant) {
      last.durationMs = Math.round(n);
      last.durationFixed = true;
    }
  }
  finish() {
    this.closeTurn();
    this.flushPending();
    let msgs = this.msgs;
    let dropped = this.dropped;
    if (msgs.length > this.max) {
      dropped += msgs.length - this.max;
      msgs = msgs.slice(-this.max);
    }
    msgs = msgs.map(({ durationFixed, ...m }) => this.finishMessage(m));
    if (dropped > 0)
      msgs = [{ role: "system", text: OMITTED_NOTICE(this.max), at: msgs[0]?.at || null, omitted: dropped }, ...msgs];
    // v1.2.15 hivemindInternal: how many Hivemind-internal turns were dropped; hivemindOnly: nothing else was left
    return { messages: msgs, total: this.total, truncated: dropped > 0, lastAt: this.lastAt, firstUser: this.firstUser, hivemindInternal: this.internal, hivemindOnly: this.internal > 0 && this.realUsers === 0, imagesOverBudget: this.imgDropped };
  }
  /** v1.2.7: kept turns only - pasted images saved (deduped) or left as placeholders; visualization titles from the file. */
  finishMessage(m) {
    if (Array.isArray(m.attachments) && m.attachments.some((a) => "_img" in a)) {
      m.attachments = m.attachments.map(({ _img, ...a }) => {
        if (!_img) return a;
        return saveImportedImage(this.attachmentsDir, _img, { name: a.name }) || { kind: "image", path: null, name: a.name || "Image" };
      });
    }
    if (Array.isArray(m.visualizations)) {
      m.visualizations = m.visualizations.map((v) => {
        if (v.title && v.title !== vizTitleFromPath(v.path)) return v;
        const t = vizFileTitle(v.path);
        return t ? { ...v, title: t } : v;
      });
    }
    return m;
  }
}

// ==== Line handlers — Claude Code, Codex and Antigravity ====

/** Claude Code: <home>/.claude/projects/<slug>/<sessionId>.jsonl */
function claudeHandler(stem, max, { attachmentsDir = null } = {}) {
  const T = new Turns(max, { narrate: true, attachmentsDir });
  let sid = null;
  let cwd = null;
  let customTitle = null;
  return {
    T,
    wants: (line) => !line.startsWith('{"type":"api-request') && (line.includes('"type":"user"') || line.includes('"type":"assistant"') || line.includes('"custom-title"') || line.includes('"turn_duration"')),
    feed(j) {
      if (j.type === "custom-title" && typeof j.customTitle === "string" && j.customTitle.trim()) {
        customTitle = j.customTitle.trim();
        return;
      }
      if (j.type === "system" && j.subtype === "turn_duration") {
        T.turnDuration(j.durationMs);
        return;
      }
      if (typeof j.sessionId === "string" && !sid) sid = j.sessionId;
      if (typeof j.cwd === "string" && !cwd) cwd = j.cwd;
      if ((j.type !== "user" && j.type !== "assistant") || j.isMeta || j.isSidechain || j.isCompactSummary || j.isVisibleInTranscriptOnly)
        return;
      const at = tsOf(j.timestamp);
      const c = j.message?.content;
      if (j.type === "user") {
        if (Array.isArray(c) && c.length && c.every((b) => b?.type === "tool_result")) {
          for (const b of c) { T.resolve(b.tool_use_id, !b.is_error); T.resolveFile(b.tool_use_id, !b.is_error, c.length === 1 ? j.toolUseResult : null); }
          return;
        }
        // v1.2.7: pasted screenshots are inline base64 blocks -> real image files (saved when the chat is finished)
        const atts = Array.isArray(c) ? c.filter((b) => b?.type === "image").map((b, i) => pendingImage(b.source?.type === "base64" ? b.source.data : null, `Image ${i + 1}`, T.keepImages)) : [];
        T.user(contentText(c), at, atts);
        return;
      }
      if (Array.isArray(c)) {
        for (const b of c) {
          if (!b || typeof b !== "object") continue;
          if (b.type === "tool_use") {
            const name = String(b.name || "tool");
            const step = mkStep(name, argSummary(b.input));
            if (/^(task|agent)$/i.test(name) && b.input && typeof b.input === "object") {
              step.kind = "agent";
              step.summary = clip([b.input.subagent_type, b.input.description].filter(Boolean).join(": ") || step.summary);
            }
            T.addStep(step, b.id);
            if (CLAUDE_FILE_TOOLS.includes(name)) T.fileChange(claudeFileChange(name, b.input), b.id);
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
/** Codex user content parts -> { text, images }: inline input_image data URLs become pending images named after their
 * `<image name=[Image #1] path="...">` wrapper (whose own lines are dropped from the text). */
function codexUserParts(content, keep) {
  const parts = Array.isArray(content) ? content : [];
  const images = [];
  let lastName = null;
  for (const b of parts) {
    if (b && typeof b === "object" && typeof b.text === "string") {
      const m = /<image\b[^>]*?\bpath="([^"]{1,2048})"/.exec(b.text);
      if (m) lastName = baseNameOf(m[1]);
    } else if (b?.type === "input_image") {
      const url = typeof b.image_url === "string" ? b.image_url : b.image_url?.url;
      images.push(pendingImage(dataUrlBase64(url), lastName || `Image ${images.length + 1}`, keep));
      lastName = null;
    }
  }
  const text = contentText(content).split("\n").filter((l) => !/^\s*<image\b[^>\n]*>\s*$|^\s*<\/image>\s*$/.test(l)).join("\n");
  return { text, images };
}

function codexHandler(stem, max, { attachmentsDir = null } = {}) {
  // Two views of the same log: response_item messages (preferred) and event_msg items (fallback for logs without them).
  const imageBudget = { left: PENDING_IMAGE_RAM_MAX }; // R2-M15: both views share ONE aggregate image budget
  const R = new Turns(max, { attachmentsDir, imageBudget });
  const E = new Turns(max, { attachmentsDir, imageBudget });
  let id = null;
  let cwd = null;
  let rNotes = [];
  let eNotes = [];
  const endTurn = (T, notes, at) => {
    if (!T.turnHasAssistant && notes.length) T.assistant(notes[notes.length - 1], at);
    notes.length = 0;
  };
  const both = (fn) => {
    fn(R);
    fn(E);
  };
  return {
    T: R,
    wants: (line) => line.includes('"type":"response_item"') || line.includes('"type":"event_msg"') || line.includes('"type":"session_meta"') || (!line.includes('"type":"') && line.includes('"role":')) || line.includes('"role":"user"') || line.includes('"role":"assistant"'),
    feed(j) {
      const at = tsOf(j.timestamp);
      const p = j.payload && typeof j.payload === "object" ? j.payload : j;
      if (j.type === "session_meta") {
        if (typeof p.id === "string") id = p.id;
        if (typeof p.cwd === "string") cwd = p.cwd;
        return;
      }
      if (j.type === "event_msg") {
        if (p.type === "task_started") { endTurn(R, rNotes, at); endTurn(E, eNotes, at); return; }
        if (p.type === "task_complete" || p.type === "turn_aborted") {
          endTurn(R, rNotes, at);
          endTurn(E, eNotes, at);
          both((T) => T.turnDuration(p.duration_ms));
          return;
        }
        if (p.type === "user_message") { endTurn(E, eNotes, at); E.user(p.message, at, (Array.isArray(p.images) ? p.images : []).map((u, i) => pendingImage(dataUrlBase64(u), `Image ${i + 1}`, E.keepImages))); return; }
        if (p.type === "agent_message") {
          E.assistant(p.message, at);
          return;
        }
        if (p.type === "item_completed" && p.item && typeof p.item === "object") {
          const it = p.item;
          if (it.type === "UserMessage") { endTurn(E, eNotes, at); E.user(contentText(it.content), at); }
          else if (it.type === "AgentMessage") { const t = contentText(it.content); if (it.phase === "commentary") { eNotes.push(t); E.addStep({ kind: "note", name: "Update", summary: clip(extractVisualizations(t).text) }); } else E.assistant(t, at); }
          else if (it.type === "CommandExecution") E.addStep(mkStep("shell", Array.isArray(it.command) ? it.command[it.command.length - 1] : it.command, "command"));
          else if (it.type === "FileChange") {
            for (const f of Object.keys(it.changes || {}).slice(0, 10)) E.addStep(mkStep("edit", f, "edit"));
            // v1.2.7: real per-file line counts for the "Edited N files" card (both views; preferred over patch bodies)
            if (it.status !== "failed")
              both((T) => { for (const fc of codexItemChanges(it.changes)) T.fileChange(fc, null, "event"); });
          }
          else if (it.type === "McpToolCall")
            E.addStep(mkStep(`${it.server || "mcp"}.${it.tool || "tool"}`, argSummary(it.arguments), "tool"));
          else if (it.type === "WebSearch" || it.type === "Extension") E.addStep(mkStep("web_search", it.query || argSummary(it.action), "search"));
          else if (it.type === "SubAgentActivity" && it.kind === "started")
            E.addStep(mkStep("sub-agent", [it.agent_path, it.model].filter(Boolean).join(" · "), "agent"));
          else if (it.type === "ImageView") E.addStep(mkStep("view_image", it.path, "read"));
        }
        return;
      }
      if (j.type === "response_item" || (!j.type && p.role)) {
        if (p.type === "message" || (!j.type && p.role)) {
          if (p.role === "user") {
            endTurn(R, rNotes, at);
            const u = codexUserParts(p.content, R.keepImages);
            R.user(u.text, at, u.images);
          } else if (p.role === "assistant") {
            const t = contentText(p.content);
            if (p.phase === "commentary") {
              rNotes.push(t);
              R.addStep({ kind: "note", name: "Update", summary: clip(extractVisualizations(t).text) });
            } else R.assistant(t, at);
          }
          return;
        }
        if (p.type === "function_call" || p.type === "local_shell_call") {
          const name = String(p.name || (p.type === "local_shell_call" ? "shell" : "tool"));
          R.addStep(mkStep(name, argSummary(p.arguments ?? p.action)), p.call_id);
          if (name === "apply_patch") {
            const a = parseJsonLine(String(p.arguments || ""));
            for (const fc of applyPatchChanges(a?.input ?? a?.patch ?? "")) R.fileChange(fc, null, "call");
          }
        } else if (p.type === "custom_tool_call") {
          const files = patchFiles(p.input);
          if (files.length)
            for (const f of files.slice(0, 10)) R.addStep(mkStep(p.name || "apply_patch", f, "edit"), p.call_id);
          else R.addStep(mkStep(p.name || "tool", argSummary(p.input)), p.call_id);
          if (files.length) for (const fc of applyPatchChanges(p.input)) R.fileChange(fc, null, "call");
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
      endTurn(R, rNotes, null);
      endTurn(E, eNotes, null);
      const rr = R.finish();
      const er = E.finish();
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
  const T = new Turns(max);
  let cwd = null;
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
          if (typeof j.thinking === "string" && j.thinking.trim())
            T.addStep({ kind: "thinking", name: "Thinking", summary: clip(j.thinking) });
          for (const tc of Array.isArray(j.tool_calls) ? j.tool_calls : [])
            T.addStep(mkStep(tc?.name || "tool", argSummary(tc?.args)));
          T.assistant(contentText(j.content), at);
        } else if (j.type === "GENERIC") {
          if (j.status === "DONE") T.resolveNext("done");
          else if (j.status === "ERROR") T.resolveNext("error");
          else if (j.status === "CANCELED") T.resolveNext("canceled");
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
    result() {
      const r = T.finish();
      return { id: folderId, projectPath: cwd, ...r, resumeSessionId: null };
    },
  };
}

const HANDLERS = { claude: claudeHandler, codex: codexHandler, antigravity: antigravityHandler };

// ==== Flexible parsers — logs without one fixed shape: Qwen, Copilot, Aider, OpenCode ====
// ---------------------------------------------------------------- v2.4 Wave C3: flexible document parsers
const USER_ROLES = new Set(["user", "human", "user_message", "user.message", "user_input", "prompt"]);
const ASSISTANT_ROLES = new Set(["assistant", "model", "gemini", "qwen", "ai", "bot", "copilot", "agent", "assistant_message", "assistant.message", "response"]);
const ARRAY_KEYS = ["messages", "chatMessages", "history", "conversation", "turns", "items", "entries", "chat"];
/** Plain text of Gemini-style `parts` ([{ text }, { functionCall }, { thought: true, text }]) or OpenCode text parts. */
function partsText(parts) {
  if (!Array.isArray(parts)) return "";
  return parts.filter((x) => x && typeof x === "object" && !x.thought && !x.synthetic && (x.type == null || x.type === "text") && typeof x.text === "string").map((x) => x.text).join("\n");
}
/** Tool calls / thinking found on one record -> activity steps. */
function recordSteps(m) {
  const steps = [];
  for (const tc of [...(Array.isArray(m.tool_calls) ? m.tool_calls : []), ...(Array.isArray(m.toolCalls) ? m.toolCalls : []), ...(Array.isArray(m.toolRequests) ? m.toolRequests : [])]) {
    const name = tc?.function?.name || tc?.name || tc?.toolName || "tool";
    let args = tc?.function?.arguments ?? tc?.arguments ?? tc?.args ?? tc?.input;
    if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* keep text */ } }
    steps.push(mkStep(name, typeof args === "string" ? args : argSummary(args)));
  }
  for (const part of Array.isArray(m.parts) ? m.parts : []) {
    if (!part || typeof part !== "object") continue;
    if (part.functionCall) steps.push(mkStep(part.functionCall.name || "tool", argSummary(part.functionCall.args)));
    else if (part.type === "tool" || part.type === "tool-invocation")
      steps.push(mkStep(part.tool || part.toolInvocation?.toolName || "tool", argSummary(part.state?.input ?? part.toolInvocation?.args)));
    else if ((part.thought === true || part.type === "reasoning") && typeof part.text === "string" && part.text.trim())
      steps.push({ kind: "thinking", name: "Thinking", summary: clip(part.text) });
  }
  return steps;
}
/** Feed one loosely-shaped transcript record ({ role|type, content|text|parts|message }) into Turns. */
function feedFlexibleRecord(T, rec, meta) {
  if (!rec || typeof rec !== "object") return;
  const data = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? rec.data : null;
  const m = rec.message && typeof rec.message === "object" && !Array.isArray(rec.message) ? rec.message : (data || rec);
  if (!meta.cwd) {
    const c = rec.cwd ?? m.cwd ?? data?.cwd;
    if (typeof c === "string" && c) meta.cwd = c;
  }
  const type = String(rec.type || "").toLowerCase();
  if (/^tool[._]execution[._]start$/.test(type) && data) {
    T.addStep(mkStep(data.toolName || data.name || "tool", argSummary(data.arguments ?? data.args)));
    return;
  }
  const role = String(m.role ?? rec.role ?? rec.type ?? rec.speaker ?? rec.author ?? rec.from ?? "").toLowerCase();
  const at = tsOf(rec.timestamp ?? rec.time?.created ?? rec.time ?? rec.createdAt ?? rec.created_at ?? m.timestamp ?? m.time?.created ?? m.createdAt);
  const text = contentText(m.content) || partsText(m.parts) || (typeof m.text === "string" ? m.text : "")
    || (typeof rec.message === "string" ? rec.message : "") || (typeof rec.content === "string" ? rec.content : "") || (typeof rec.text === "string" ? rec.text : "");
  if (USER_ROLES.has(role)) {
    T.user(text, at);
    return;
  }
  if (ASSISTANT_ROLES.has(role)) {
    for (const st of recordSteps(m)) T.addStep(st);
    T.assistant(text, at);
  }
}
/** The turn list inside a parsed JSON document (array, or the first array under a known key). */
function recordsOf(doc) {
  if (Array.isArray(doc)) return doc;
  if (!doc || typeof doc !== "object") return [];
  for (const k of ARRAY_KEYS) if (Array.isArray(doc[k])) return doc[k];
  return [];
}
const strOf = (...vals) => {
  for (const v of vals) if (typeof v === "string" && v.trim()) return v.trim();
  return null;
};
/** The speaker role feedFlexibleRecord() would read from one record ("" when it carries none). */
function flexRole(rec) {
  const data = rec?.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? rec.data : null;
  const m = rec?.message && typeof rec.message === "object" && !Array.isArray(rec.message) ? rec.message : (data || rec);
  return String(m?.role ?? rec?.role ?? rec?.type ?? rec?.speaker ?? rec?.author ?? rec?.from ?? "").toLowerCase();
}
/**
 * v2.4.2 R2-M13: ONE record feeder for documents and JSONL alike. A record that carries no speaker role but holds a turn
 * list is a whole (single-line) document: its turns are fed and it becomes the head; anything else is one turn record —
 * so a one-line JSONL transcript imports its single record instead of being dropped.
 */
function createFlexibleFeeder(T, meta) {
  let head = null;
  const feed = (rec) => {
    if (Array.isArray(rec)) {
      for (const r of rec) feedFlexibleRecord(T, r, meta);
      return;
    }
    if (!rec || typeof rec !== "object") return;
    const role = flexRole(rec);
    if (!USER_ROLES.has(role) && !ASSISTANT_ROLES.has(role)) {
      const nested = recordsOf(rec);
      if (nested.length) {
        head ||= rec;
        for (const r of nested) feedFlexibleRecord(T, r, meta);
        return;
      }
    }
    feedFlexibleRecord(T, rec, meta);
  };
  return { feed, head: () => head };
}
function flexibleResult(T, id, head, meta) {
  const r = T.finish();
  return {
    id, projectPath: strOf(head?.cwd, head?.projectPath, head?.directory, head?.workspace, meta.cwd),
    customTitle: strOf(head?.title, head?.name, head?.summary), ...r, resumeSessionId: null,
  };
}

/**
 * Qwen Code / GitHub Copilot CLI / OpenCode export: parse a whole transcript document (`{ messages | chatMessages |
 * history }` JSON, a bare array of turns / Gemini `{ role, parts }` contents, or JSONL `{ role, content }` /
 * `{ type: "user.message", data }` records). Unknown shapes simply yield no turns (never throws).
 */
export function parseFlexibleTranscript(text, id, { max = MAX_MESSAGES } = {}) {
  const T = new Turns(max);
  const meta = { cwd: null };
  const feeder = createFlexibleFeeder(T, meta);
  const raw = String(text ?? "").replace(/^\uFEFF/, "");
  let doc = null;
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) { try { doc = JSON.parse(raw); } catch { doc = null; } }
  if (doc != null && typeof doc === "object")
    feeder.feed(doc); // a document, OR a single-record (one-line) JSONL transcript
  else for (const l of raw.split(/\r?\n/)) {
    const j = parseJsonLine(l);
    if (j) feeder.feed(j);
  }
  return flexibleResult(T, id, feeder.head(), meta);
}

/** v2.4.2 R2-M14: whole JSON documents are read (async) and parsed in one piece only up to this size; JSONL streams. */
export const DOC_JSON_MAX_BYTES = 32 * 1024 * 1024;
const DOC_YIELD_EVERY = 2000;
/**
 * v2.4.2 R2-M14: async, bounded twin of parseFlexibleTranscript for files. JSONL is streamed line by line
 * (streamLines, yielding to the event loop); a whole JSON document is read with fs.promises and parsed only when
 * <= DOC_JSON_MAX_BYTES, its turns fed in yielding chunks — never a blocking 64 MiB readFileSync + JSON.parse.
 */
async function parseFlexibleFile(file, id, max) {
  const T = new Turns(max);
  const meta = { cwd: null };
  const feeder = createFlexibleFeeder(T, meta);
  let st = null;
  try { st = await fs.promises.stat(file); } catch { st = null; }
  if (!st?.isFile() || st.size > DOC_READ_MAX) return flexibleResult(T, id, null, meta);
  const head = (await readHead(file, 64 * 1024, { zstd: false })).replace(/^\uFEFF/, "").trimStart();
  const nl = head.indexOf("\n");
  const firstLine = nl < 0 ? head : head.slice(0, nl);
  const wholeDoc = head.startsWith("[") || (head.startsWith("{") && !parseJsonLine(firstLine));
  if (wholeDoc && st.size <= DOC_JSON_MAX_BYTES) {
    let doc = null;
    try { doc = JSON.parse((await fs.promises.readFile(file, "utf8")).replace(/^\uFEFF/, "")); } catch { doc = null; }
    if (doc && typeof doc === "object") {
      const role = Array.isArray(doc) ? "" : flexRole(doc);
      const isRecord = !Array.isArray(doc) && (USER_ROLES.has(role) || ASSISTANT_ROLES.has(role));
      const list = isRecord ? [] : Array.isArray(doc) ? doc : recordsOf(doc);
      if (!list.length) {
        feeder.feed(doc);
        return flexibleResult(T, id, feeder.head(), meta);
      } // one record (R2-M13)
      for (let i = 0; i < list.length; i++) {
        feedFlexibleRecord(T, list[i], meta);
        if ((i + 1) % DOC_YIELD_EVERY === 0) await yieldToLoop();
      }
      return flexibleResult(T, id, Array.isArray(doc) ? null : doc, meta);
    }
  }
  let n = 0;
  try {
    for await (const line of streamLines(file, { zstd: false })) {
      if (++n % DOC_YIELD_EVERY === 0) await yieldToLoop();
      const j = parseJsonLine(line);
      if (j) feeder.feed(j);
    }
  } catch { /* unreadable mid-stream: whatever streamed so far */ }
  return flexibleResult(T, id, feeder.head(), meta);
}

/**
 * Aider `.aider.chat.history.md`: `# aider chat started at <date>` session headers, `#### ` user prompts (consecutive
 * lines join), `> ` blockquote tool output (kept as activity steps) and plain markdown assistant replies.
 */
function createAiderParser(id, max, projectPath) {
  const T = new Turns(max);
  let at = null;
  let user = null;
  let reply = [];
  let quote = [];
  const flushQuote = () => {
    const q = quote.join(" ").trim();
    quote = [];
    if (q) T.addStep(mkStep("Aider", q));
  };
  const flushReply = () => {
    const r = reply.join("\n").replace(/^\n+|\n+$/g, "");
    reply = [];
    if (r.trim()) T.assistant(r, at);
  };
  const flushUser = () => {
    if (user != null) {
      T.user(user.join("\n"), at);
      user = null;
    }
  };
  return {
    line(line) {
      const started = /^# aider chat started at (.+)$/.exec(line);
      if (started) {
        flushUser();
        flushQuote();
        flushReply();
        at = tsOf(started[1].trim().replace(" ", "T")) || at;
        return;
      }
      const prompt = /^#### ?(.*)$/.exec(line);
      if (prompt) {
        if (user == null) {
          flushQuote();
          flushReply();
          user = [];
        }
        user.push(prompt[1]);
        return;
      }
      if (user != null) flushUser();
      if (/^>( |$)/.test(line)) {
        flushReply();
        quote.push(line.replace(/^> ?/, ""));
        return;
      }
      if (quote.length && !line.trim()) {
        flushQuote();
        return;
      }
      if (quote.length) flushQuote();
      reply.push(line);
    },
    finish() {
      flushUser();
      flushQuote();
      flushReply();
      return { id, projectPath, customTitle: null, ...T.finish(), resumeSessionId: null };
    },
  };
}
export function parseAiderHistory(text, id, { max = MAX_MESSAGES, projectPath = null } = {}) {
  const p = createAiderParser(id, max, projectPath);
  for (const line of String(text ?? "").replace(/^\uFEFF/, "").split(/\r?\n/)) p.line(line);
  return p.finish();
}
/** v2.4.2 R2-M14: Aider history streamed line by line (yielding), never one blocking read of the whole file. */
async function parseAiderFile(file, id, max, projectPath) {
  const p = createAiderParser(id, max, projectPath);
  let st = null;
  try { st = await fs.promises.stat(file); } catch { st = null; }
  if (!st?.isFile() || st.size > DOC_READ_MAX) return p.finish();
  let n = 0;
  try {
    for await (const line of streamLines(file, { zstd: false })) {
      if (++n % DOC_YIELD_EVERY === 0) await yieldToLoop();
      p.line(line);
    }
  } catch { /* unreadable mid-stream: whatever streamed so far */ }
  return p.finish();
}

/**
 * OpenCode: `session` = the session JSON ({ id, title, directory, time }), `messages` = [{ info, parts }] read from
 * storage/message/<sessionID>/*.json and storage/part/<sessionID>/<messageID>/*.json (or inline `parts`).
 */
export function parseOpenCodeMessages(session, messages, id, { max = MAX_MESSAGES } = {}) {
  const T = new Turns(max);
  const list = (Array.isArray(messages) ? messages : []).map((x) => (x && x.info ? x : { info: x, parts: x?.parts }))
    .filter((x) => x.info && typeof x.info === "object")
    .sort((a, b) => (Number(a.info.time?.created) || 0) - (Number(b.info.time?.created) || 0));
  for (const { info, parts } of list) {
    const ps = Array.isArray(parts) ? parts : [];
    const at = tsOf(info.time?.created);
    const text = partsText(ps) || contentText(info.content);
    if (info.role === "user") T.user(text, at);
    else if (info.role === "assistant") {
      for (const st of recordSteps({ parts: ps })) T.addStep(st);
      T.assistant(text, at);
    }
  }
  return { id, projectPath: strOf(session?.directory, session?.cwd), customTitle: strOf(session?.title), ...T.finish(), resumeSessionId: null };
}
const DOC_READ_MAX = 64 * 1024 * 1024;
/** v2.4.2 R2-M14: async, size-capped JSON file read (null when missing / too big / not a JSON object). */
async function readJsonFileAsync(f, max = 8 * 1024 * 1024) {
  try {
    const st = await fs.promises.stat(f);
    if (!st.isFile() || st.size > max) return null;
    return parseJsonLine((await fs.promises.readFile(f, "utf8")).replace(/^\uFEFF/, ""));
  } catch { return null; }
}
async function jsonFilesInAsync(dir, cap = 5000) {
  let ents = [];
  try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { ents = []; }
  return ents.filter((e) => e.isFile() && /\.json$/i.test(e.name)).slice(0, cap).map((e) => path.join(dir, e.name)).sort();
}
const jsonFilesIn = (dir, cap = 5000) => listDir(dir).filter((e) => e.isFile() && /\.json$/i.test(e.name)).slice(0, cap).map((e) => path.join(dir, e.name)).sort();
/** The OpenCode `storage` folder that holds a session file's sibling `message/` and `part/` folders. */
function openCodeStorageOf(file) {
  let storage = path.dirname(file);
  for (let i = 0; i < 6 && path.basename(storage).toLowerCase() !== "storage"; i++) storage = path.dirname(storage);
  return storage;
}
/**
 * v2.4.2 R2-M12 (OpenCode): the session file barely changes while a session grows — its turns live in sibling
 * storage/message/<sid>/*.json and storage/part/<sid>/<msg>/*.json files. This fingerprint (file count + newest mtime of
 * those folders and files) joins the summary cache key, so an updated OpenCode session never serves a stale import.
 */
export function openCodeSiblingFingerprint(file) {
  const storage = openCodeStorageOf(file);
  const sid = path.basename(file, ".json");
  if (!CHAT_ID_RE.test(sid)) return "0:0";
  let n = 0;
  let newest = 0;
  const seen = (p) => {
    const st = safeStat(p);
    if (st) {
      n++;
      if ((st.mtimeMs || 0) > newest) newest = st.mtimeMs || 0;
    }
    return st;
  };
  const msgDir = path.join(storage, "message", sid);
  if (seen(msgDir)) for (const f of jsonFilesIn(msgDir)) seen(f);
  const partDir = path.join(storage, "part", sid);
  if (seen(partDir)) {
    for (const e of listDir(partDir).slice(0, 5000)) {
      if (!e.isDirectory()) continue;
      const d = path.join(partDir, e.name);
      if (seen(d)) for (const f of jsonFilesIn(d, 2000)) seen(f);
    }
  }
  return `${n}:${newest}`;
}
/** OpenCode session file -> parsed chat (reads its sibling storage/message + storage/part folders, read-only, async). */
async function loadOpenCodeSession(c, max) {
  const session = await readJsonFileAsync(c.file);
  if (!session) return parseFlexibleTranscript("", c.stem, { max });
  if (recordsOf(session).length) {
    const r = parseFlexibleTranscript(JSON.stringify(session), c.stem, { max });
    return r;
  }
  const storage = openCodeStorageOf(c.file);
  const sid = typeof session.id === "string" && CHAT_ID_RE.test(session.id) ? session.id : path.basename(c.file, ".json");
  const msgs = [];
  let n = 0;
  for (const f of await jsonFilesInAsync(path.join(storage, "message", sid))) {
    const info = await readJsonFileAsync(f, 4 * 1024 * 1024);
    if (!info) continue;
    let parts = Array.isArray(info.parts) ? info.parts : null;
    if (!parts && typeof info.id === "string" && CHAT_ID_RE.test(info.id)) {
      parts = [];
      for (const p of await jsonFilesInAsync(path.join(storage, "part", sid, info.id), 2000)) {
        const part = await readJsonFileAsync(p, 4 * 1024 * 1024);
        if (part) parts.push(part);
      }
    }
    msgs.push({ info, parts: parts || [] });
    if (++n % 50 === 0) await yieldToLoop();
  }
  return parseOpenCodeMessages(session, msgs, c.stem, { max });
}
const DOC_SOURCES = new Set(EXTRA_IMPORT_SOURCES);
/** Parse one extra-source candidate (size-capped, read-only, async and yielding — R2-M14). */
async function parseDocChat(c, max) {
  if (c.source === "opencode") return loadOpenCodeSession(c, max);
  if (c.source === "aider")
    return parseAiderFile(c.file, c.stem, max, path.resolve(c.root) === path.resolve(os.homedir()) ? null : c.root);
  return parseFlexibleFile(c.file, c.stem, max);
}
const runSync = (h, lines) => {
  for (const j of lines) if (j && typeof j === "object") h.feed(j);
  return h.result();
};

// ==== Parse entry points — lines in tests, streams for real files ====
/** Sync parsers over already-parsed line objects (tests / small inputs). */
export function parseClaudeSession(lines, fileStem, { max = MAX_MESSAGES, attachmentsDir = null } = {}) {
  return runSync(claudeHandler(fileStem, max, { attachmentsDir }), lines);
}
export function parseCodexSession(lines, fileStem, { max = MAX_MESSAGES, attachmentsDir = null } = {}) {
  return runSync(codexHandler(fileStem, max, { attachmentsDir }), lines);
}
export function parseAntigravityTranscript(lines, folderId, { max = MAX_MESSAGES } = {}) {
  return runSync(antigravityHandler(folderId, max), lines);
}

/** Stream-parse one candidate file (any size; .zst decompressed on the fly). */
export async function parseChatFile(c, { max = MAX_MESSAGES, zstd = ZSTD_SUPPORTED, attachmentsDir = null } = {}) {
  if (DOC_SOURCES.has(c.source)) {
    const parsed = await parseDocChat(c, max);
    rememberSummary(c, parsed);
    return parsed;
  } // v2.4 Wave C3
  const h = HANDLERS[c.source](c.stem, max, { attachmentsDir });
  let n = 0;
  for await (const line of streamLines(c.file, { zstd })) {
    if (++n % 5000 === 0) await yieldToLoop(); // giant logs never starve the HTTP server
    if (!line || !h.wants(line)) continue;
    const peeked = h.peek?.(line);
    if (peeked) {
      h.feed(peeked);
      continue;
    }
    const j = parseJsonLine(line);
    if (j) h.feed(j);
  }
  const parsed = h.result();
  rememberSummary(c, parsed);
  return parsed;
}

// ==== File discovery — which files may be a chat ====

function claudeFiles(root, ls = listDir) {
  const out = [];
  for (const proj of ls(root)) {
    if (!proj.isDirectory()) continue;
    for (const f of ls(path.join(root, proj.name))) {
      if (f.isFile() && f.name.endsWith(".jsonl"))
        out.push({ source: "claude", root, file: path.join(root, proj.name, f.name), stem: f.name.slice(0, -6) });
    }
  }
  return out;
}
function codexFiles(root, ls = listDir) {
  const out = [];
  const walk = (d, depth) => {
    if (depth > 5) return;
    for (const e of ls(d)) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && /\.jsonl(?:\.zst)?$/i.test(e.name))
        out.push({ source: "codex", root, file: p, stem: e.name.replace(/\.jsonl(?:\.zst)?$/i, "") });
    }
  };
  walk(root, 0);
  return out;
}
/** Antigravity: transcript_full.jsonl (untruncated) when present, else transcript.jsonl. */
function antigravityFile(root, id) {
  const logs = path.join(root, id, ".system_generated", "logs");
  for (const n of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const f = path.join(logs, n);
    if (safeStat(f)?.isFile()) return f;
  }
  return null;
}
function antigravityFiles(root, ls = listDir) {
  const out = [];
  for (const conv of ls(root)) {
    if (!conv.isDirectory() || !CHAT_ID_RE.test(conv.name)) continue;
    const f = antigravityFile(root, conv.name);
    if (f) out.push({ source: "antigravity", root, file: f, stem: conv.name });
  }
  return out;
}
// ==== Discovery for the extra CLIs — names that smell like secrets are never opened ====
// ---------------------------------------------------------------- v2.4 Wave C3: Qwen Code / Copilot CLI / Aider / OpenCode
// Read-only discovery of the other installer CLIs' local histories. Credential / settings files are never opened:
// candidate names must look like a transcript AND pass SECRET_NAME_RE, and only .json / .jsonl / .md are considered.

/** Names that may hold credentials, tokens or settings - never listed, never read. */
export const SECRET_NAME_RE = /(?:cred|token|auth|oauth|secret|passw|api[-_]?key|apikey|setting|config|account|install|mcp|hosts|apps\.json|google_accounts|keys?\.json|^\.env|\.pem$|\.key$)/i;
const EXTRA_WALK_MAX_FILES = 4000;
const hash8 = (s, n = 8) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, n);
/** Stable chat id for a transcript file: its own name when that is a unique-looking id, else name + folder hash. */
function extraStem(root, file) {
  const base = path.basename(file).replace(/\.(?:jsonl|json)$/i, "");
  if (CHAT_ID_RE.test(base) && base.length >= 16 && /\d/.test(base)) return base;
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80) || "chat";
  return `${clean}-${hash8(path.relative(root, path.dirname(file)).toLowerCase())}`;
}
function walkTranscripts(source, root, ls, accept, maxDepth = 6) {
  const out = [];
  const walk = (d, depth, rel) => {
    if (depth > maxDepth || out.length >= EXTRA_WALK_MAX_FILES) return;
    for (const e of ls(d)) {
      if (out.length >= EXTRA_WALK_MAX_FILES) break;
      if (e.name.startsWith(".") && depth > 0) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!/^(?:node_modules|extensions|bin|cache|tmp-cache|logs?)$/i.test(e.name))
          walk(p, depth + 1, [...rel, e.name.toLowerCase()]);
        continue;
      }
      if (!e.isFile() || !/\.(?:jsonl|json)$/i.test(e.name) || SECRET_NAME_RE.test(e.name)) continue;
      if (accept(e.name.toLowerCase(), rel)) out.push({ source, root, file: p, stem: extraStem(root, p) });
    }
  };
  walk(root, 0, []);
  return out;
}
const CHATTY_DIR = /^(?:chats?|sessions?|session-state|history-session-state|history|checkpoints?|conversations?)$/;
const CHATTY_NAME = /^(?:session|chat|checkpoint|conversation|history)[-_.]/;
/** Qwen Code: ~/.qwen/(tmp|projects)/<hash>/chats/*.json(l), checkpoint-*.json (never settings / oauth_creds / logs.json). */
function qwenFiles(root, ls = listDir) {
  return walkTranscripts("qwen", root, ls, (name, rel) => name !== "logs.json" && (rel.some((x) => CHATTY_DIR.test(x)) || CHATTY_NAME.test(name)));
}
/** GitHub Copilot CLI: ~/.copilot/session-state/*.jsonl, history-session-state/session_*.json (never auth / hosts / config). */
function copilotFiles(root, ls = listDir) {
  return walkTranscripts("copilot", root, ls, (name, rel) => rel.some((x) => CHATTY_DIR.test(x)) || CHATTY_NAME.test(name));
}
/** OpenCode: <data>/storage/session/(info/)<project>/<ses_id>.json session files (messages / parts live beside them). */
function opencodeFiles(root, ls = listDir) {
  return walkTranscripts("opencode", root, ls, (name, rel) => rel.includes("session") && !rel.includes("message") && !rel.includes("part") && !rel.includes("diff") && !rel.includes("share"), 7);
}
export const AIDER_HISTORY_FILE = ".aider.chat.history.md";
/** Aider: `.aider.chat.history.md` in the root folder itself (home folder or a project folder; never recursive). */
function aiderFiles(root) {
  const f = path.join(root, AIDER_HISTORY_FILE);
  const st = safeStat(f);
  return st?.isFile() ? [{ source: "aider", root, file: f, stem: `aider-${hash8(path.resolve(f).toLowerCase(), 16)}` }] : [];
}

const FINDERS = { claude: claudeFiles, codex: codexFiles, antigravity: antigravityFiles, qwen: qwenFiles, copilot: copilotFiles, aider: aiderFiles, opencode: opencodeFiles };
/** v1.2.8: candidate chat logs of ONE source under ONE root folder (readdir only, read-only). */
export function findChatFiles(source, root) { try { return FINDERS[source] ? FINDERS[source](root) : []; } catch { return []; } }
/**
 * v1.2.26 audit R3: strict variant of findChatFiles -> { files, ok }. ok is false when the root is missing / not a
 * folder or ANY listing failed (permissions, busy, too many open files), so Live Sync can tell "empty" from "failed" and
 * never seeds or forgets a folder it could not read. A sub-folder that vanished mid-listing (ENOENT) is not a failure.
 */
// Live sync needs to know the difference between an empty folder and one that could not be read, so ok is part of the answer.
export function findChatFilesStrict(source, root) {
  const finder = FINDERS[source];
  if (!finder) return { files: [], ok: false };
  try {
    if (!fs.statSync(root).isDirectory()) return { files: [], ok: false };
  } catch {
    return { files: [], ok: false };
  }
  let ok = true;
  const ls = (d) => {
    try { return fs.readdirSync(d, { withFileTypes: true }); } catch (e) {
      if (d === root || (e?.code !== "ENOENT" && e?.code !== "ENOTDIR")) ok = false;
      return [];
    }
  };
  try {
    const files = finder(root, ls);
    return { files, ok };
  } catch {
    return { files: [], ok: false };
  }
}
/** v1.2.8: the Antigravity transcript of one conversation folder (null when missing). */
export function antigravityTranscript(root, id) {
  return CHAT_ID_RE.test(String(id || "")) ? antigravityFile(root, id) : null;
}

/** Stable chat id from the file name (Claude forks share their parent's sessionId, so the file stem is the id). */
export function idOf(c) {
  if (c.source === "codex") {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(c.stem);
    return m ? m[1] : c.stem;
  }
  return c.stem;
}

// ==== Classification — chat, helper run or scheduled run, from the head only ====

/** v1.2.15: raw head text whose first prompt is the Queen context frame (the line may be cut off by the head size). */
const RAW_QUEEN_HEAD_RE = /"(?:content|text|message)":"\s*#\s*Hivemind Desktop\s*(?:—|\\u2014|-+)\s*Queen Bee context/;
/** v1.2.15: first real user prompt in a log head (complete lines only), or null. */
function firstUserPromptInHead(source, head) {
  let n = 0;
  for (const line of completeLines(head)) {
    if (++n > 400) break;
    if (!line.includes('"user"')) continue;
    const j = parseJsonLine(line);
    if (!j) continue;
    let text = null;
    if (source === "claude") {
      if (j.type !== "user" || j.isMeta || j.isSidechain || j.isCompactSummary) continue;
      const c = j.message?.content;
      if (Array.isArray(c) && c.length && c.every((b) => b?.type === "tool_result")) continue;
      text = contentText(c);
    } else {
      const p = j.payload && typeof j.payload === "object" ? j.payload : j;
      if (j.type === "event_msg" && p.type === "user_message") text = String(p.message ?? "");
      else if ((j.type === "response_item" || !j.type) && p.role === "user") text = contentText(p.content);
      else continue;
    }
    const t = String(text || "").trim();
    if (!t || SYSTEMISH.test(t)) continue;
    return t;
  }
  return null;
}
/** v1.2.15: is this log one of Hivemind's own CLI runs (Queen / worker bee / Direct chat), judged from its head? */
export function isHivemindInternalHead(source, head) {
  const h = String(head || "");
  if (RAW_QUEEN_HEAD_RE.test(h.slice(0, 256 * 1024))) {
    // only when that frame is the FIRST prompt (a real chat later resumed by Queen Bee stays a chat)
    const first = firstUserPromptInHead(source, h);
    if (first == null || isHivemindInternalPrompt(first)) return true;
  }
  const first = firstUserPromptInHead(source, h);
  return first != null && isHivemindInternalPrompt(first);
}

/**
 * Classify a candidate from the head of its log only. Returns { kind, cwd } where kind is "chat" | "headless" |
 * "subagent" | "scheduled" | "released" | "empty" | "unreadable".
 */
export async function classifyChat(c, { zstd = ZSTD_SUPPORTED, throwTransient = false } = {}) {
  if (DOC_SOURCES.has(c.source)) { // v2.4 Wave C3: Hivemind's own runs drop out when parsed (their turns are skipped)
    const head = await readHead(c.file, 8 * 1024, { throwTransient });
    if (!head.trim()) return { kind: "empty", cwd: null };
    if (c.source === "opencode" && /"parentID"\s*:\s*"/.test(head)) return { kind: "subagent", cwd: null };
    return { kind: "chat", cwd: null };
  }
  if (c.source === "antigravity") {
    const head = await readHead(c.file, 8 * 1024, { throwTransient });
    const first = head.split("\n")[0] || "";
    const type = /"type":"([A-Z_]+)"/.exec(first.slice(0, 600))?.[1];
    if (type) return { kind: type === "USER_INPUT" ? "chat" : "subagent", cwd: null };
    if (!first.trim()) return { kind: "empty", cwd: null };
    return { kind: /"role":"(?:user|human)"/i.test(first) ? "chat" : "subagent", cwd: firstField(first, "cwd") };
  }
  if (c.source === "claude") {
    if (safeStat(path.join(path.dirname(c.file), `${c.stem}.desktop-released.json`))?.isFile())
      return { kind: "released", cwd: null };
    const head = await readHead(c.file, 128 * 1024, { throwTransient });
    const userAt = head.search(/"type":"(?:user|assistant)"/);
    if (userAt < 0) return { kind: head.length < 128 * 1024 ? "empty" : "chat", cwd: firstField(head, "cwd") };
    const entry = firstField(head, "entrypoint") || "";
    const cwd = firstField(head, "cwd");
    if (/^sdk/i.test(entry)) return { kind: "headless", cwd };
    if (/"isSidechain":(true|false)/.exec(head)?.[1] === "true") return { kind: "subagent", cwd };
    if (firstField(head, "turnOrigin") === "scheduled") return { kind: "scheduled", cwd };
    if (isHivemindInternalHead("claude", head)) return { kind: "hivemind", cwd }; // v1.2.15: Hivemind's own run
    return { kind: "chat", cwd };
  }
  // codex
  if (isZst(c.file) && (!zstd || !ZSTD_SUPPORTED)) return { kind: "unreadable", cwd: null };
  const head = await readHead(c.file, 64 * 1024, { zstd, throwTransient });
  const first = head.split("\n")[0] || "";
  if (!first.includes('"session_meta"')) return { kind: first.trim() ? "chat" : "empty", cwd: null };
  const originator = firstField(first, "originator") || "";
  const srcStr = firstField(first, "source");
  const srcObj = /"source":\{/.test(first);
  const threadSource = firstField(first, "thread_source") || "";
  const cwd = firstField(first, "cwd");
  if (originator === "codex_exec" || srcStr === "exec") return { kind: "headless", cwd };
  if (srcObj || threadSource === "subagent" || /"parent_thread_id":"/.test(first)) return { kind: "subagent", cwd };
  if (isHivemindInternalHead("codex", head)) return { kind: "hivemind", cwd }; // v1.2.15: Hivemind's own run
  return { kind: "chat", cwd };
}

// ==== Titles — the CLI's own name first, else the first question ====

/** Unescape a protobuf text-format string body (\n \t \" \\ \xHH \ooo octal UTF-8 bytes). */
export function unescapeProtoString(s) {
  const bytes = [];
  const str = String(s ?? "");
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch !== "\\") {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const n = str[++i];
    if (n === undefined) break;
    const simple = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, "\\": 92, "'": 39, '"': 34, "?": 63 }[n];
    if (simple !== undefined) {
      bytes.push(simple);
      continue;
    }
    if (n === "x" || n === "X") {
      const m = /^[0-9a-fA-F]{1,2}/.exec(str.slice(i + 1));
      if (m) {
        bytes.push(parseInt(m[0], 16));
        i += m[0].length;
        continue;
      }
    }
    if (/[0-7]/.test(n)) {
      const m = /^[0-7]{1,3}/.exec(str.slice(i));
      bytes.push(parseInt(m[0], 8) & 0xff);
      i += m[0].length - 1;
      continue;
    }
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
    if (j && typeof j.id === "string" && typeof j.thread_name === "string" && j.thread_name.trim())
      map.set(j.id, j.thread_name.trim());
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
  for (const k of ["customTitle", "title", "summary"])
    if (e && typeof e[k] === "string" && e[k].trim()) return e[k].trim();
  return null;
}
const lastCustomTitle = (text) => {
  let t = null;
  for (const m of String(text || "").matchAll(/"type":"custom-title","customTitle":"((?:[^"\\]|\\.)*)"/g)) {
    const v = jsonStr(m[1]).trim();
    if (v) t = v;
  }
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
  else if (DOC_SOURCES.has(c.source)) t = parsed?.customTitle || null; // v2.4 Wave C3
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
  if (!HANDLERS[c.source]) return null; // v2.4 Wave C3 document sources carry firstUser from their full parse
  const head = await readHead(c.file, 512 * 1024);
  if (!head) return null;
  const h = HANDLERS[c.source](c.stem, 50);
  for (const line of completeLines(head)) {
    if (!h.wants(line)) continue;
    const p = h.peek?.(line);
    if (p) {
      h.feed(p);
      continue;
    }
    const j = parseJsonLine(line);
    if (j) h.feed(j);
    if (h.T?.firstUser) break;
  }
  return h.T?.firstUser || null;
}

// ==== Summary cache — big chats are counted once ====

const summaryCache = new Map();
const cacheKey = (c) => {
  const st = safeStat(c.file);
  if (!st) return null;
  const base = `${c.file}|${st.size}|${st.mtimeMs}`;
  return c.source === "opencode" ? `${base}|oc:${openCodeSiblingFingerprint(c.file)}` : base; // R2-M12: sibling message / part mtimes
};
function rememberSummary(c, parsed) {
  const k = cacheKey(c);
  if (!k) return;
  if (summaryCache.size > 4000) summaryCache.delete(summaryCache.keys().next().value);
  summaryCache.set(k, { total: parsed.total ?? parsed.messages.filter((m) => m.role !== "system").length, lastAt: parsed.lastAt, firstUser: parsed.firstUser, customTitle: parsed.customTitle || null, cwd: parsed.projectPath || null });
}

// ==== Scan and load — the listed file is the loaded file (V2M-07) ====

/**
 * v2.4.2 R2-H5: ONE deterministic order for duplicate chat candidates (the same id found in several folders): newest
 * mtime first, then the normalized path as a stable tie-break. Listing (scanImportableChats) and loadChat() both use it,
 * so clicking a listed chat always loads the very transcript that was listed.
 */
export const canonicalPathKey = (file) => {
  try { return path.resolve(String(file)).replace(/\\/g, "/").toLowerCase(); } catch { return String(file); }
};
export function compareCandidates(a, b) {
  const d = (Number(b?.mtime) || 0) - (Number(a?.mtime) || 0);
  if (d) return d;
  const pa = canonicalPathKey(a?.file);
  const pb = canonicalPathKey(b?.file);
  return pa < pb ? -1 : pa > pb ? 1 : 0;
}
/** The canonical candidate among duplicates (an explicit `preferFile` that is among them wins). null when empty. */
export function selectCanonicalCandidate(cands, { preferFile = null } = {}) {
  const list = (Array.isArray(cands) ? cands : []).filter(Boolean);
  if (!list.length) return null;
  if (preferFile) {
    const want = canonicalPathKey(preferFile);
    const hit = list.find((c) => canonicalPathKey(c.file) === want);
    if (hit) return hit;
  }
  return [...list].sort(compareCandidates)[0];
}

/** Every candidate file per source with stat info (no contents read). */
function discover(rootLists, sources) {
  const out = [];
  for (const s of sources) {
    if (!FINDERS[s]) continue;
    for (const r of rootLists[s] || []) for (const c of FINDERS[s](r)) {
      const st = safeStat(c.file);
      if (st) out.push({ ...c, mtime: st.mtimeMs || 0, size: st.size || 0 });
    }
  }
  return out;
}

function summaryOf(c, { title, parsed = null, cached = null, cwd = null, kind = "chat", note = null }) {
  // v1.2.26 audit R2: the listed id (Import modal -> manual import key) must be the same id Live Folder Sync and the
  // auto-import key a log by (idOf = file name). A Codex log whose name carries no uuid was listed under its
  // session_meta id while Live Sync imported it under its file stem: one conversation, two threads (and "already
  // imported" never matched). The parser's id is only the fallback when the file name is not a usable id.
  const fileId = idOf(c);
  const id = CHAT_ID_RE.test(String(fileId || "")) ? fileId : (parsed?.id || fileId);
  const resumeId = parsed?.resumeSessionId && CHAT_ID_RE.test(String(parsed.resumeSessionId)) ? parsed.resumeSessionId : id;
  const total = parsed ? (parsed.total ?? parsed.messages.length) : cached ? cached.total : null;
  const out = {
    id, source: c.source, sourceLabel: SOURCE_LABEL[c.source], key: importedKey(c.source, id),
    projectPath: parsed?.projectPath || cached?.cwd || cwd || null, title, updatedAt: parsed?.lastAt || cached?.lastAt || c.mtime || Date.now(),
    messageCount: total, sizeBytes: c.size ?? null, resumeSessionId: c.source === "claude" || c.source === "codex" ? resumeId : null, kind, hidden: kind !== "chat",
  };
  if (note) out.note = note;
  return out;
}

/**
 * Read-only scan of every importable chat. Classification happens BEFORE ranking and the cap applies PER SOURCE, so
 * one source's sub-agents can never starve another. Returns { chats, hidden: { headless, subagent, scheduled,
 * released }, zstdSupported }. includeHidden adds the hidden runs (flagged hidden: true).
 */
export async function scanImportableChats({ homeDir = os.homedir(), limit = 200, sources = ALL_IMPORT_SOURCES, extraDirs = {}, projectDirs = [], roots = null, withMessages = false, includeHidden = false, zstd = ZSTD_SUPPORTED, chunk = 16, attachmentsDir = null } = {}) {
  const rootLists = roots || importRootLists(homeDir, extraDirs, { projectDirs });
  const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
  const cands = discover(rootLists, sources);
  const hidden = { headless: 0, subagent: 0, scheduled: 0, released: 0, hivemind: 0 };
  const kept = [];
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const cls = await classifyChat(c, { zstd });
    c.kind = cls.kind;
    c.cwd = cls.cwd;
    if (cls.kind in hidden) hidden[cls.kind]++;
    if (cls.kind === "chat" || cls.kind === "unreadable" || (includeHidden && cls.kind in hidden)) kept.push(c);
    if ((i + 1) % chunk === 0) await yieldToLoop();
  }
  const chats = [];
  for (const s of sources) {
    const list = kept.filter((c) => c.source === s).sort(compareCandidates); // R2-H5: same order loadChat() uses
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
      try {
        if (withMessages || (!cached && est <= QUICK_PARSE_MAX))
          parsed = await parseChatFile(c, { zstd, attachmentsDir: withMessages ? attachmentsDir : null });
      } catch {
        parsed = null;
      }
      if (parsed && !parsed.messages.some((m) => m.role !== "system")) continue; // nothing importable
      if (!parsed && cached && cached.total === 0)
        continue; // cached as empty on an earlier scan: still nothing importable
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

/**
 * v1.2.8 Live Folder Sync: parse ONE candidate file ({ source, root, file, stem }) with the same rich parsers as Import
 * (pasted images, visualizations, file-change cards) and return the importable chat, or null when it holds no turns.
 */
export async function loadChatFile(c, { zstd = ZSTD_SUPPORTED, max = MAX_MESSAGES, attachmentsDir = null } = {}) {
  const st = safeStat(c.file);
  if (!st?.isFile()) return null;
  const cand = { ...c, mtime: st.mtimeMs || Date.now(), size: st.size ?? null };
  const parsed = await parseChatFile(cand, { zstd, max, attachmentsDir });
  if (!parsed.messages.some((m) => m.role !== "system")) return null;
  const title = await resolveTitle(cand, parsed);
  const id = idOf(cand);
  return { ...summaryOf(cand, { title, parsed }), id, key: importedKey(c.source, id), messages: parsed.messages, truncated: parsed.truncated, total: parsed.total ?? null, hivemindInternal: parsed.hivemindInternal || 0 };
}

/** Back-compat: just the visible chats, newest first (async since v1.2.3 - logs are streamed). */
export async function listImportableChats(opts = {}) { return (await scanImportableChats(opts)).chats; }

/** Load the full (newest MAX_MESSAGES) turns of one chat. Throws {status: 400} on a bad id / source, {status: 404} when not found. */
export async function loadChat({ homeDir = os.homedir(), source, id, file = null, extraDirs = {}, projectDirs = [], roots: rootsOverride = null, zstd = ZSTD_SUPPORTED, max = MAX_MESSAGES, attachmentsDir = null } = {}) {
  if (!ALL_IMPORT_SOURCES.includes(source))
    throw Object.assign(new Error(`source must be one of ${ALL_IMPORT_SOURCES.join(", ")}`), { status: 400 });
  if (typeof id !== "string" || !CHAT_ID_RE.test(id) || id.includes(".."))
    throw Object.assign(new Error("invalid chat id"), { status: 400 });
  const roots = rootsOverride?.[source] || importRootLists(homeDir, extraDirs, { projectDirs })[source];
  let cands = [];
  if (source === "antigravity") {
    for (const r of roots) {
      const f = antigravityFile(r, id);
      if (f) cands.push({ source, root: r, file: f, stem: id });
    }
  } else {
    const all = roots.flatMap((r) => FINDERS[source](r)); // v1.2.26 audit R3: never pass flatMap's index as `ls`
    cands = all.filter((c) => c.stem === id || idOf(c) === id);
    if (!cands.length) {
      // The id may come from inside the file (sessionId / session_meta) rather than the file name.
      for (const c of all) { if ((await readHead(c.file, 64 * 1024, { zstd })).includes(id)) cands.push(c); }
    }
  }
  // v2.4.2 R2-H5: stat every duplicate, then walk them in the SAME canonical order the listing used (newest mtime, path
  // tie-break); an explicit candidate `file` (when it is one of them) goes first.
  for (const c of cands) {
    const st = safeStat(c.file);
    c.mtime = st?.mtimeMs || 0;
    c.size = st?.size ?? null;
  }
  cands.sort(compareCandidates);
  const preferred = file ? selectCanonicalCandidate(cands, { preferFile: file }) : null;
  if (preferred && cands[0] !== preferred) cands = [preferred, ...cands.filter((c) => c !== preferred)];
  for (const c of cands) {
    const resolved = path.resolve(c.file);
    if (!roots.some((r) => resolved.startsWith(path.resolve(r) + path.sep))) continue; // containment (defence in depth)
    const parsed = await parseChatFile(c, { zstd, max, attachmentsDir });
    if (!parsed.messages.some((m) => m.role !== "system")) continue;
    const title = await resolveTitle(c, parsed);
    return { ...summaryOf(c, { title, parsed }), id, key: importedKey(source, id), messages: parsed.messages, truncated: parsed.truncated };
  }
  throw Object.assign(new Error("chat not found"), { status: 404 });
}

// ==== Into the store — by hand or automatic, never twice ====

const normPath = (p) => {
  try { return path.resolve(String(p)).replace(/[\\/]+$/, "").toLowerCase(); } catch { return null; }
};
/** The user's own project whose folder equals or contains `cwd` (deepest match), or null. Never creates one. */
export function projectForCwd(projects, cwd) {
  const c = cwd ? normPath(cwd) : null;
  if (!c) return null;
  let best = null;
  for (const pr of projects || []) {
    const p = pr?.path ? normPath(pr.path) : null;
    if (!p) continue;
    if (c === p || c.startsWith(p + path.sep.toLowerCase()) || c.startsWith(`${p}/`) || c.startsWith(`${p}\\`)) {
      if (!best || p.length > normPath(best.path).length) best = pr;
    }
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
export async function autoImportChats(store, dirs = {}, { roots = null, limit = AUTO_IMPORT_MAX, chunk = AUTO_IMPORT_CHUNK, onRead, shouldStop = () => false, zstd = ZSTD_SUPPORTED, attachmentsDir = store?.dataDir ? path.join(store.dataDir, "attachments") : null } = {}) {
  const rootLists = {};
  if (roots) {
    for (const s of IMPORT_SOURCES) if (Array.isArray(roots[s]) && roots[s].length) rootLists[s] = roots[s];
  } else for (const s of IMPORT_SOURCES) {
    const d = cleanImportDir(dirs?.[s]);
    if (d) rootLists[s] = [d];
  }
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
  } catch {
    result.failed++;
    return result;
  }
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
    if (seen.has(key) || store.findThreadByImportedKey(key)) {
      result.skipped++;
      continue;
    }
    seen.add(key);
    try {
      onRead?.(c.file);
      const parsed = await parseChatFile(c, { zstd, attachmentsDir });
      if (parsed.messages.some((m) => m.role !== "system")) {
        const title = await resolveTitle(c, parsed);
        const chat = { ...summaryOf(c, { title, parsed }), key, messages: parsed.messages };
        const { created } = importChatIntoStore(store, chat, { save: false });
        if (created) {
          result.imported++;
          dirty = true;
        } else result.skipped++;
      }
    } catch { result.failed++; }
    if ((i + 1) % step === 0) await yieldToLoop();
  }
  // v2.4.2 R2-M16: the import only counts once it is on disk. A failed final save() is surfaced (ok: false + the error),
  // never reported as `imported: N`.
  if (dirty) {
    try { store.save(); } catch (e) {
      result.ok = false;
      result.saveError = String(e?.message || e || "save failed").slice(0, 200);
      result.unsaved = result.imported;
      result.failed += result.imported;
      result.imported = 0;
      return result;
    }
  }
  result.ok = true;
  return result;
}
