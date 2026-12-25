// Standalone app state + optional "Sync Antigravity" bridge + deterministic planned.md updater.
//
// Does NOT own: tables and SQL (db_store.mjs, studio_store.mjs), backups (storage_hygiene.mjs), or what a protocol means (router.mjs).
// Data flow: load -> repair and normalize -> change in memory -> save only the changed rows -> emit -> server -> UI.
// Partners: db_migrate.mjs (state.json to database), chat_import.mjs and live_sync.mjs (CLI chats), handoff.mjs, backgrounds.mjs.
// Rules: DAT-01 (never lose messages), DAT-02 (flush on exit), DAT-04, DAT-06 (row saves), DAT-08 (slim snapshots), HST-06.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { PROTOCOLS, PRIOS, TASK_MODEL_SLOTS, DEFAULT_TASK_MODELS } from "./router.mjs";
import { DEFAULT_ORDER, PROVIDER_CATALOG, EXTRA_CLI_IDS, DIRECT_PROVIDER_RE, SIGNIN_CLIS, MODEL_EFFORTS } from "./discovery.mjs";
import { normalizeCapabilityDefaults } from "./capabilities.mjs";
import { normalizeOnboarding, migrateOnboarding } from "./setup_defaults.mjs"; // v1.3.18 First-Time Setup
import { DEFAULT_APPEARANCE, normalizeAppearance, migrateAppearance, STYLES } from "./appearance.mjs";
import { defaultLayout, normalizeLayout, migrateLayout } from "../web/flex_tree.js";
import { normalizeExtensions } from "./extensions.mjs";
import { normalizeAutoCompact, isImportedArchive } from "./context_meter.mjs";
import { cleanSuggestion } from "./prompt_suggest.mjs";
import { normalizeUpdateSettings, DEFAULT_UPDATE_SETTINGS } from "./updater.mjs";
import { normalizeKeybinds, migrateKeybinds, defaultKeybinds, addLaterDefaults, LATER_DEFAULT_IDS } from "../web/keybinds.js";
import { IMPORT_SOURCES, cleanImportDir, isHivemindInternalPrompt, isHivemindProtocolReply } from "./chat_import.mjs";
import { cleanUserTurn, cleanVizPath } from "../web/import_text.js";
import { writeHandoff, removeHandoff, shouldAutoHandoff, HANDOFF_DELAY_MS } from "./handoff.mjs";
import { normalizeWorkTimers, migrateWorkTimers } from "./work_timers.mjs";
import { settleChecklist } from "./step_checklist.mjs"; // v1.2.34
import { enforceBackupRetention, pendingRecovery } from "./storage_hygiene.mjs"; // v2.4.3 DAT-09 writer-side backup cap
import { DB_FILENAME, createMethodStore, openDatabase, writeFullState, readFullState, recordUsageEvent, checkpoint as dbCheckpoint, quickCheck as dbQuickCheck, appendCompactedArchive, readCompactedArchives, compactedArchiveMeta, migrateCompactedArchives, writeRowsIncremental, tableBackedKeys } from "./db_store.mjs"; // v2.0 Phase 1
import { migrateStateJsonToSqlite, isConfirmedDbCorruption, restoreFromLastGood } from "./db_migrate.mjs"; // v2.0 Phase 1
import { normalizePlanLabels } from "./plan_detect.mjs";
import { normalizeQuickLaunch, patchQuickLaunch, upsertItem, removeItem } from "./quick_launch.mjs"; // v1.2.34
import { normalizeLinkClick, LINK_CLICK_DEFAULTS } from "../web/link_click.js"; // v2.3 per-file-type chat link clicks
import { normalizeBgMode, normalizeSlideshow, normalizeZoneBackgrounds, normalizeScopedBackgrounds, migrateBackgrounds, migrateZoneBackgrounds, copyPanelImage, bgZoneId, bgImageKey, clearPanelImage, DEFAULT_SLIDESHOW } from "./backgrounds.mjs";
import { createStudioStore, PAUSED_ON_RESTART } from "./studio_store.mjs"; // v2.6.0 Studio rows (SQLite only)
import { normalizeDeptPath } from "./studio_ownership.mjs"; // v2.6.0
import { normalizeBrowserApprovals } from "./browser_approvals.mjs"; // v2.4.4 (BRW-04) revocable agent browser approval scopes

export { STYLES, normalizeAppearance, migrateAppearance, DEFAULT_APPEARANCE, normalizeLayout, migrateLayout, defaultLayout, normalizeKeybinds, migrateKeybinds };

// ==== Window and import defaults ====
/** v1.2.3 Wave 2 window / tray / startup switches (booleans; closeToTray, trayNotifications & hardwareAcceleration default ON — × hides to the tray). */
export const DEFAULT_WINDOW_SETTINGS = Object.freeze({ closeToTray: true, trayNotifications: true, startWithWindows: false, hardwareAcceleration: true });

/** v1.2.3 Wave 3: custom chat-import folders per CLI ("" = use only the CLI's default folder). */
export const DEFAULT_CHAT_IMPORT_DIRS = Object.freeze({ claude: "", codex: "", antigravity: "" });

// ==== Imported chats — clean their messages, and the one-time cleanups of older imports ====
// ------------------------------------------------ v1.2.3 imported-chat messages + one-time importCleanupV2 migration

const IMPORT_STEP_KINDS = new Set(["command", "edit", "read", "search", "agent", "thinking", "tool", "note"]);
const cut = (s, n) => String(s ?? "").slice(0, n);
/** Sanitized structured `steps` of an imported assistant turn (tool / command / edit / thinking / sub-agent rows). */
function cleanSteps(steps) {
  if (!Array.isArray(steps)) return null;
  const out = [];
  for (const s of steps.slice(0, 40)) {
    if (!s || typeof s !== "object") continue;
    const kind = IMPORT_STEP_KINDS.has(s.kind) ? s.kind : "tool";
    // v1.2.7: a progress note (pre-tool narration moved out of the reply) keeps up to 1000 characters
    const step = { kind, name: cut(s.name || s.kind || "tool", 80), summary: cut(s.summary, kind === "note" ? 1000 : 240) };
    if (["done", "error", "canceled"].includes(s.status)) step.status = s.status;
    out.push(step);
  }
  return out.length ? out : null;
}
/** v1.2.7: same-origin attachment URL of a saved image (/api/attachments/<file>.<png|jpg|gif|webp>). */
export const ATTACHMENT_URL_RE = /^\/api\/attachments\/[\w-]{1,80}\.(?:png|jpg|gif|webp)$/;
/** Sanitized `attachments` of an imported turn: [{ kind: "image" | "file", path | null, name }] or (v1.2.7 pasted images
 * saved under <dataDir>/attachments) [{ name, kind: "image", url }]. */
function cleanAttachments(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const a of list.slice(0, 20)) {
    if (!a || typeof a !== "object") continue;
    if (typeof a.url === "string" && ATTACHMENT_URL_RE.test(a.url)) {
      out.push({ name: cut(a.name || "Image", 200), kind: "image", url: a.url });
      continue;
    }
    const p = typeof a.path === "string" && a.path.length <= 2048 && !/[\0\r\n]/.test(a.path) ? a.path : null;
    out.push({ kind: a.kind === "image" ? "image" : "file", path: p, name: cut(a.name || (p ? p.split(/[\\/]/).pop() : "attachment"), 200) });
  }
  return out.length ? out : null;
}
const FILE_ACTIONS = new Set(["created", "edited", "deleted"]);
const lineNum = (n) => (Number.isFinite(n) ? Math.max(0, Math.min(10_000_000, Math.round(n))) : 0);
/** v1.2.7: sanitized `fileChanges` of an imported reply: [{ path, name, action: created | edited | deleted, added, removed }]. */
export function cleanFileChanges(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const c of list.slice(0, 50)) {
    if (!c || typeof c !== "object" || typeof c.path !== "string" || !c.path || c.path.length > 2048 || /[\0\r\n]/.test(c.path))
      continue;
    out.push({ path: c.path, name: cut(c.name || c.path.split(/[\\/]/).pop(), 200), action: FILE_ACTIONS.has(c.action) ? c.action : "edited", added: lineNum(c.added), removed: lineNum(c.removed) });
  }
  return out.length ? out : null;
}
/** v1.2.7: sanitized `visualizations` of an imported reply: [{ path (absolute .html / .htm), title }]. */
export function cleanVisualizations(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const v of list.slice(0, 12)) {
    const p = cleanVizPath(v?.path);
    if (p)
      out.push({ path: p, title: cut(v.title || "Visualization", 120), ...(v.lead === true ? { lead: true } : {}) });
  }
  return out.length ? out : null;
}
/** Imported CLI turns -> stored messages (role user | assistant | system; meta.imported + steps / attachments / duration). */
function importedMessageList(t, messages, now = Date.now()) {
  const list = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = m?.role === "user" ? "user" : m?.role === "system" ? "system" : "assistant";
    const at = Number.isFinite(m?.at) && m.at > 0 ? m.at : now;
    const meta = { imported: true, source: t.importedFrom };
    const steps = role === "assistant" ? cleanSteps(m?.steps) : null;
    const atts = cleanAttachments(m?.attachments);
    if (steps) meta.steps = steps;
    if (atts) meta.attachments = atts;
    const files = role === "assistant" ? cleanFileChanges(m?.fileChanges) : null;
    const viz = role === "assistant" ? cleanVisualizations(m?.visualizations) : null;
    if (files) meta.fileChanges = files;
    if (viz) meta.visualizations = viz;
    if (role === "assistant" && Number.isFinite(m?.durationMs) && m.durationMs > 0)
      meta.durationMs = Math.round(m.durationMs);
    if (role === "system" && Number.isInteger(m?.omitted)) meta.omitted = m.omitted;
    list.push({ id: newId("msg"), threadId: t.id, role, text: String(m?.text ?? ""), meta, at });
  }
  return list;
}

/** importCleanupV2: state schema version written once the one-time chat-import cleanup has run. */
export const IMPORT_SCHEMA_V2 = 2;
/** v1.2.7 importCleanupV3: current import schema (rich display: pasted images, visualizations, file-change cards). */
export const IMPORT_SCHEMA = 3;
const segs = (p) => String(p || "").replace(/\\/g, "/").split("/").filter(Boolean).map((s) => s.toLowerCase());
/**
 * Generic "never a real user project" folders the old auto-import turned into projects: a bare drive root, the OS temp
 * folder (or any Temp / tmp segment), AppData (app installs, CLI scratch workspaces), Program Files, Codex Desktop's
 * auto-named scratch folders (Documents/Codex/...) and the CLIs' own data folders (.claude / .codex / .gemini).
 */
export function isBogusProjectPath(p, { tmpDir = os.tmpdir() } = {}) {
  const s = String(p || "").trim();
  if (!s) return true;
  if (/^[A-Za-z]:[\\/]*$/.test(s) || /^[\\/]+$/.test(s)) return true;
  const norm = (x) => x.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (tmpDir && (norm(s) === norm(tmpDir) || norm(s).startsWith(`${norm(tmpDir)}/`))) return true;
  const parts = segs(s);
  if (parts.some((x) => x === "temp" || x === "tmp" || x === "appdata" || x === "program files" || x === "program files (x86)" || x === ".claude" || x === ".codex" || x === ".gemini"))
    return true;
  for (let i = 0; i < parts.length - 1; i++) if (parts[i] === "documents" && parts[i + 1] === "codex") return true;
  return false;
}

/**
 * One-time importCleanupV2 (pure; mutates `state`). Old imports had no assistant replies, raw wrappers, wrong titles and
 * auto-created junk projects. This:
 *  1. deletes imported threads never continued in Hivemind (and not pinned) - they re-import cleanly afterwards;
 *  2. cleans wrappers in place on imported user turns of threads that WERE continued (empty turns dropped);
 *  3. removes projects the import created (an imported thread linked to THAT project was created within 10 s of the
 *     project itself) or with a bogus path, when they hold no native thread with messages and are not pinned; a
 *     non-bogus project that still holds a kept (continued or pinned) imported thread is never removed;
 *  4. flags a one-time re-import (state.importReimport) for the sources that were imported before.
 * Returns a report; state.importSchema is set to IMPORT_SCHEMA.
 */
export function migrateImportCleanupV2(state, { cleanText = cleanUserTurn, tmpDir = os.tmpdir(), now = Date.now() } = {}) {
  const report = { removedThreads: 0, cleanedThreads: 0, removedProjects: 0, reimportSources: [] };
  const threads = Array.isArray(state.threads) ? state.threads : [];
  const msgs = state.messages && typeof state.messages === "object" ? state.messages : {};
  const imported = threads.filter((t) => t && typeof t.importedKey === "string" && t.importedKey);
  const sources = new Set();
  const importTimesByProject = new Map();
  for (const t of imported) {
    if (!t.projectId || !Number.isFinite(t.createdAt)) continue;
    if (!importTimesByProject.has(t.projectId)) importTimesByProject.set(t.projectId, []);
    importTimesByProject.get(t.projectId).push(t.createdAt);
  }
  const IMPORT_PROJECT_WINDOW_MS = 10_000;
  const drop = new Set();
  for (const t of imported) {
    const list = Array.isArray(msgs[t.id]) ? msgs[t.id] : [];
    // One message written in Hivemind makes the chat the user's own work, so it is cleaned but never dropped.
    const untouched = list.every((m) => m?.meta?.imported === true);
    if (untouched && !t.pinned) {
      drop.add(t.id);
      if (IMPORT_SOURCES.includes(t.importedFrom)) sources.add(t.importedFrom);
      continue;
    }
    const out = [];
    let changed = false;
    for (const m of list) {
      if (m?.meta?.imported === true && m.role === "user" && typeof m.text === "string") {
        const { text, attachments } = cleanText(m.text);
        if (text !== m.text) changed = true;
        if (!text && !attachments.length) {
          changed = true;
          continue;
        }
        const next = { ...m, text };
        if (attachments.length && !m.meta.attachments) next.meta = { ...m.meta, attachments };
        out.push(next);
      } else out.push(m);
    }
    if (changed) {
      msgs[t.id] = out;
      report.cleanedThreads++;
    }
  }
  if (drop.size) {
    state.threads = threads.filter((t) => !drop.has(t.id));
    for (const id of drop) delete msgs[id];
    report.removedThreads = drop.size;
  }
  const projects = Array.isArray(state.projects) ? state.projects : [];
  const remove = new Set();
  for (const p of projects) {
    if (!p || p.pinned) continue;
    const native = (state.threads || []).some((t) => t.projectId === p.id && !t.importedKey && (msgs[t.id] || []).length > 0);
    if (native) continue;
    if (isBogusProjectPath(p.path, { tmpDir })) {
      remove.add(p.id);
      continue;
    }
    // Kept (continued or pinned) imported threads still live here: never pull their project (and cwd) out from under them.
    const holdsKeptImport = (state.threads || []).some((t) => t.projectId === p.id && t.importedKey);
    if (holdsKeptImport) continue;
    const linkedTimes = importTimesByProject.get(p.id) || [];
    const fromImport = Number.isFinite(p.createdAt) && linkedTimes.some((at) => Math.abs(at - p.createdAt) <= IMPORT_PROJECT_WINDOW_MS);
    if (fromImport) remove.add(p.id);
  }
  if (remove.size) {
    state.projects = projects.filter((p) => !remove.has(p.id));
    for (const t of state.threads || []) if (remove.has(t.projectId)) t.projectId = null;
    if (remove.has(state.activeProjectId)) state.activeProjectId = state.projects[0]?.id || null;
    report.removedProjects = remove.size;
  }
  for (const s of state.setupPreset?.chatImport?.sources || []) if (IMPORT_SOURCES.includes(s) && drop.size) sources.add(s);
  report.reimportSources = IMPORT_SOURCES.filter((s) => sources.has(s));
  if (report.reimportSources.length) state.importReimport = { pending: true, sources: report.reimportSources, at: now };
  state.importSchema = IMPORT_SCHEMA_V2;
  return report;
}

/** Sources whose imported threads get the v1.2.7 rich-display refresh (Antigravity turns carry no inline images / viz). */
export const IMPORT_V3_SOURCES = Object.freeze(["claude", "codex"]);
/**
 * v1.2.7 one-time importCleanupV3 (pure; mutates `state`). Flags every UNTOUCHED imported Claude Code / Codex thread
 * (every message still an imported one, not pinned) for a background refresh from its CLI log, so chats imported by
 * v1.2.6 get their real pasted images, Codex visualizations and "Created / Edited N files" cards. Nothing is deleted:
 * projects, native threads, continued or pinned imports, priorities, keybinds and layout are never touched here.
 * Returns { refreshThreads }; state.importSchema is set to IMPORT_SCHEMA (3).
 */
export function migrateImportCleanupV3(state, { now = Date.now() } = {}) {
  const threads = Array.isArray(state.threads) ? state.threads : [];
  const msgs = state.messages && typeof state.messages === "object" ? state.messages : {};
  const ids = [];
  for (const t of threads) {
    if (!t || typeof t.importedKey !== "string" || !t.importedKey || t.pinned) continue;
    const source = t.importedKey.slice(0, t.importedKey.indexOf(":"));
    if (!IMPORT_V3_SOURCES.includes(source)) continue;
    const list = Array.isArray(msgs[t.id]) ? msgs[t.id] : [];
    if (list.length && list.every((m) => m?.meta?.imported === true)) ids.push(t.id);
  }
  if (ids.length) state.importRefreshV3 = { pending: true, threadIds: ids, at: now };
  state.importSchema = IMPORT_SCHEMA;
  return { refreshThreads: ids.length };
}

// ------------------------------------------------ v1.2.15 importQueenCleanV4 (leaked Queen Bee internals)

const QUEEN_CONTEXT_TEXT_RE = /^\s*#\s*Hivemind Desktop\s*[—-]+\s*Queen Bee context/;
const isImported = (m) => m?.imported === true || m?.meta?.imported === true;
/**
 * A message Live Folder Sync copied out of Hivemind's own Queen Bee / worker CLI log: an IMPORTED raw "# Hivemind
 * Desktop — Queen Bee context" prompt, an imported Hivemind worker / Direct prompt, or an imported raw reply that starts
 * with REPLY_TO_USER: and has DISPATCH_PLAN / PLANNED_OPS. Only imported messages ever match: native user messages,
 * native Queen Bee replies (role "queen"), worker results, system lines and chats that merely quote the markers never do.
 */
export function isLeakedQueenMessage(m) {
  if (!m || typeof m !== "object" || !isImported(m)) return false;
  const text = String(m.text ?? "");
  if (m.role === "user") return QUEEN_CONTEXT_TEXT_RE.test(text) || isHivemindInternalPrompt(text);
  if (m.role === "assistant") return isHivemindProtocolReply(text);
  return false;
}

/**
 * v1.2.15 turn-aware leak scan of one thread's messages -> Set of indexes to remove. Every isLeakedQueenMessage, plus,
 * after a removed imported Queen Bee context prompt, every imported assistant reply of that same turn (including a
 * partial / stopped REPLY_TO_USER-only one) up to the next real user message or non-imported Queen Bee message.
 */
export function leakedQueenIndexes(list) {
  const out = new Set();
  if (!Array.isArray(list)) return out;
  let inLeakedTurn = false;
  list.forEach((m, i) => {
    if (!m || typeof m !== "object") return;
    if (isLeakedQueenMessage(m)) {
      out.add(i);
      if (m.role === "user") inLeakedTurn = QUEEN_CONTEXT_TEXT_RE.test(String(m.text ?? ""));
      return;
    }
    if (!inLeakedTurn) return;
    if (m.role === "user" || (m.role === "queen" && !isImported(m))) {
      inLeakedTurn = false;
      return;
    }
    if (m.role === "assistant" && isImported(m)) out.add(i);
  });
  return out;
}

/** How many leaked Queen internals the state holds (0 = the migration has nothing to do and needs no backup). */
export function countQueenLeaks(state) {
  let n = 0;
  for (const list of Object.values(state?.messages && typeof state.messages === "object" ? state.messages : {}))
    n += leakedQueenIndexes(list).size;
  return n;
}

/**
 * v1.2.15 one-time importQueenCleanV4 (pure; mutates `state`; the caller backs state.json up first). Removes every
 * leaked Queen internal message (leakedQueenIndexes: imported messages only, turn-aware). An imported thread that held
 * NOTHING but leaked internals (a native Hivemind chat mislabeled as an imported "Claude Code" chat) is removed with
 * its now-empty message list unless it is pinned. Projects, settings, native threads, native user messages and real
 * Queen replies are never touched. Returns { removedMessages, removedThreads, threadIds }; state.queenCleanV4 records it.
 */
export function migrateQueenCleanV4(state, { now = Date.now() } = {}) {
  const threads = Array.isArray(state.threads) ? state.threads : [];
  const msgs = state.messages && typeof state.messages === "object" ? state.messages : (state.messages = {});
  let removedMessages = 0;
  const dropThreads = new Set();
  const touched = [];
  for (const t of threads) {
    if (!t?.id || !Array.isArray(msgs[t.id])) continue;
    const list = msgs[t.id];
    const drop = leakedQueenIndexes(list);
    if (!drop.size) continue;
    const keep = list.filter((_, i) => !drop.has(i));
    removedMessages += drop.size;
    touched.push(t.id);
    if (t.importedKey && !t.pinned && !keep.some((m) => m && m.role !== "system")) dropThreads.add(t.id);
    else msgs[t.id] = keep;
  }
  if (dropThreads.size) {
    state.threads = threads.filter((t) => !dropThreads.has(t?.id));
    for (const id of dropThreads) delete msgs[id];
  }
  state.queenCleanV4 = { at: now, removedMessages, removedThreads: dropThreads.size };
  return { removedMessages, removedThreads: dropThreads.size, threadIds: touched };
}

// ------------------------------------------------ v2.1.4 full-context migration (reset stale pre-v1.3.31 CLI sessions)

/**
 * v2.1.4: schema marker for full-history context packing (introduced in v1.3.31). Existing threads created before
 * full-history packing still carry old native CLI session IDs (`cliSessions` / `queenCtxHash` / non-archive
 * `resumeSessionId`) seeded with only the old 12/20-message slice. Resetting those stale session pointers once forces
 * the very next turn to start fresh with `packHistory()` packing the full thread into the Context budget — preserving
 * every message, pin, checkpoint, and untouched imported archive.
 */
export const FULL_CONTEXT_SCHEMA = 2;

/** Count threads that still hold pre-full-context session pointers (or lack the schema stamp). */
export function countLegacyContextThreads(state) {
  const threads = Array.isArray(state?.threads) ? state.threads : [];
  const msgsMap = state?.messages && typeof state.messages === "object" ? state.messages : {};
  let staleSessions = 0;
  let unstamped = 0;
  for (const t of threads) {
    if (!t || typeof t !== "object" || !t.id) continue;
    if (Number(t.contextSchema) >= FULL_CONTEXT_SCHEMA) continue;
    unstamped++;
    const msgs = Array.isArray(msgsMap[t.id]) ? msgsMap[t.id] : [];
    const untouchedArchive = isImportedArchive(t, msgs);
    const hasCli = Boolean(t.cliSessions && typeof t.cliSessions === "object" && Object.keys(t.cliSessions).length > 0);
    const hasHash = Boolean(t.queenCtxHash);
    const hasStaleResume = !untouchedArchive && typeof t.resumeSessionId === "string" && t.resumeSessionId.length > 0;
    if (hasCli || hasHash || hasStaleResume) staleSessions++;
  }
  return { staleSessions, unstamped };
}

/**
 * v2.1.4 one-time (and restored-backup-safe) migration (pure; mutates `state`). Clears stale pre-full-context
 * `cliSessions`, `queenCtxHash`, and non-archive `resumeSessionId` on any thread below FULL_CONTEXT_SCHEMA so the next
 * turn re-packs full thread history into a clean session. Untouched imported archives keep their `resumeSessionId`.
 */
export function migrateFullContextV2(state, { now = Date.now() } = {}) {
  const threads = Array.isArray(state?.threads) ? state.threads : [];
  const msgsMap = state?.messages && typeof state.messages === "object" ? state.messages : {};
  const resetIds = [];
  let stampedThreads = 0;
  for (const t of threads) {
    if (!t || typeof t !== "object" || !t.id) continue;
    if (Number(t.contextSchema) >= FULL_CONTEXT_SCHEMA) continue;
    const msgs = Array.isArray(msgsMap[t.id]) ? msgsMap[t.id] : [];
    const untouchedArchive = isImportedArchive(t, msgs);
    const hasCli = Boolean(t.cliSessions && typeof t.cliSessions === "object" && Object.keys(t.cliSessions).length > 0);
    const hasHash = Boolean(t.queenCtxHash);
    const hasStaleResume = !untouchedArchive && typeof t.resumeSessionId === "string" && t.resumeSessionId.length > 0;
    if (hasCli || hasHash || hasStaleResume) {
      t.cliSessions = {};
      if ("queenCtxHash" in t) delete t.queenCtxHash;
      if (!untouchedArchive && t.resumeSessionId) t.resumeSessionId = null;
      resetIds.push(t.id);
    }
    t.contextSchema = FULL_CONTEXT_SCHEMA;
    stampedThreads++;
  }
  state.contextSchema = FULL_CONTEXT_SCHEMA;
  if (resetIds.length > 0 || !state.contextMigrationV2) {
    state.contextMigrationV2 = { at: now, schema: FULL_CONTEXT_SCHEMA, resetThreads: resetIds.length, stampedThreads };
  }
  return { resetThreads: resetIds.length, stampedThreads, threadIds: resetIds };
}

/** Strict validation of settings.chatImportDirs (partial patches merge onto cur). Throws on bad values. */
export function normalizeChatImportDirs(v, cur = DEFAULT_CHAT_IMPORT_DIRS) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("chatImportDirs must be an object");
  const out = { ...DEFAULT_CHAT_IMPORT_DIRS, ...migrateChatImportDirs(cur) };
  for (const [k, val] of Object.entries(v)) {
    if (!IMPORT_SOURCES.includes(k)) throw new Error(`chatImportDirs keys must be ${IMPORT_SOURCES.join(", ")}`);
    const clean = cleanImportDir(val);
    if (clean === null) throw new Error(`chatImportDirs.${k} must be an absolute folder path`);
    out[k] = clean;
  }
  return out;
}

/** Lenient load-time cleanup of settings.chatImportDirs: invalid entries are dropped to "". */
export function migrateChatImportDirs(v) {
  const out = { ...DEFAULT_CHAT_IMPORT_DIRS };
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const k of IMPORT_SOURCES) out[k] = cleanImportDir(v[k]) || "";
  return out;
}

// ==== Live sync rules — merge a CLI's transcript with what was written here ====

/** Sources whose Hivemind replies are written back to the CLI's own log by --resume (two-way); Antigravity is one-way. */
export const LIVE_SYNC_TWO_WAY = Object.freeze(["claude", "codex"]);
const LIVE_SYNC_KEYS = Object.freeze(["enabled", "sources"]);

/** Strict validation of a settings.liveSync patch ({ enabled?, sources?: { claude?, codex?, antigravity? } }). */
export function normalizeLiveSync(v, cur) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("liveSync must be an object");
  for (const k of Object.keys(v))
    if (!LIVE_SYNC_KEYS.includes(k)) throw new Error(`liveSync keys must be ${LIVE_SYNC_KEYS.join(", ")}`);
  const out = { enabled: cur?.enabled !== false, sources: { claude: false, codex: false, antigravity: false, ...(cur?.sources || {}) } };
  if ("enabled" in v) {
    if (typeof v.enabled !== "boolean") throw new Error("liveSync.enabled must be true or false");
    out.enabled = v.enabled;
  }
  if ("sources" in v) {
    if (!v.sources || typeof v.sources !== "object" || Array.isArray(v.sources))
      throw new Error("liveSync.sources must be an object");
    for (const [k, val] of Object.entries(v.sources)) {
      if (!IMPORT_SOURCES.includes(k)) throw new Error(`liveSync.sources keys must be ${IMPORT_SOURCES.join(", ")}`);
      if (typeof val !== "boolean") throw new Error(`liveSync.sources.${k} must be true or false`);
      out.sources[k] = val;
    }
  }
  for (const k of Object.keys(out.sources)) if (!IMPORT_SOURCES.includes(k)) delete out.sources[k];
  return out;
}

const syncNorm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 4000);
/** Same conversational turn? (user <-> user; a Hivemind queen / worker / assistant reply <-> an imported assistant reply). */
function sameTurn(local, ext) {
  const lr = local.role === "user" ? "user" : ["queen", "worker", "assistant"].includes(local.role) ? "assistant" : null;
  if (!lr || lr !== (ext.role === "user" ? "user" : ext.role === "assistant" ? "assistant" : null)) return false;
  const a = syncNorm(local.text);
  const b = syncNorm(ext.text);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 12 && (a.includes(b) || b.includes(a)));
}
const isLocalMsg = (m) => m?.meta?.imported !== true;
/** Two-way dedupe: a local turn only matches a transcript copy written within this window of it (when both are dated). */
export const SYNC_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000;
const dated = (m) => Number.isFinite(m?.at) && m.at > 0;
const withinWindow = (a, b) => !dated(a) || !dated(b) || Math.abs(a.at - b.at) <= SYNC_MATCH_WINDOW_MS;
const realTurns = (list) => list.reduce((n, m) => n + (m.role === "system" ? (Number.isInteger(m.meta?.omitted) ? m.meta.omitted : 0) : 1), 0);

/**
 * v1.2.8 pure merge for Live Folder Sync. `current` = the thread's stored messages, `fresh` = the freshly parsed CLI
 * transcript (already shaped by importedMessageList, meta.imported === true). Rules:
 *  - every Hivemind-only (local) message is kept, with its id / meta / usage / checkpoint links, in its own order;
 *  - two-way sources (Claude Code / Codex --resume): a transcript copy of a turn Hivemind already holds locally is
 *    dropped (the local copy wins), so continued turns never show twice; an unflushed local tail simply stays. Only
 *    GENUINELY NEW transcript entries (ones that did not inherit an id from the already-synced imported prefix) dated
 *    within SYNC_MATCH_WINDOW_MS of the local turn can match, so a later local "yes" / "ok" / "continue" never drops
 *    a historic imported turn with the same text;
 *  - one-way sources (Antigravity): the synced prefix is replaced and local replies are never touched;
 *  - unchanged imported turns keep their message ids (smart chat diff: no flashing, no reloaded charts);
 *  - a transcript with fewer real turns than already synced (file rewritten / truncated) is refused (never shrinks).
 * Returns { list, changed, refused? }.
 */
export function mergeSyncedMessages(current, fresh, { twoWay = false } = {}) {
  const cur = Array.isArray(current) ? current : [];
  const oldImported = cur.filter((m) => !isLocalMsg(m));
  const local = cur.filter(isLocalMsg);
  if (realTurns(fresh) < realTurns(oldImported)) return { list: cur, changed: false, refused: "shorter" };
  // keep ids of unchanged imported turns
  const ids = new Map();
  for (const m of oldImported) {
    const k = `${m.role}\u0000${m.at}\u0000${m.text}`;
    if (!ids.has(k)) ids.set(k, []);
    ids.get(k).push(m.id);
  }
  const inherited = new Set();
  let ext = fresh.map((m, i) => {
    const q = ids.get(`${m.role}\u0000${m.at}\u0000${m.text}`);
    if (!q?.length) return m;
    inherited.add(i);
    return { ...m, id: q.shift() };
  });
  if (twoWay && local.length) {
    // never match inside the already-synced prefix: start after the last entry that inherited an imported id
    const firstNew = inherited.size ? Math.max(...inherited) + 1 : 0;
    const drop = new Set();
    let from = firstNew;
    for (const l of local) {
      for (let i = from; i < ext.length; i++)
        if (!drop.has(i) && !inherited.has(i) && withinWindow(l, ext[i]) && sameTurn(l, ext[i])) {
          drop.add(i);
          from = i + 1;
          break;
        }
    }
    ext = ext.filter((_, i) => !drop.has(i));
  }
  // stable merge of the two ordered sequences by time (ties: transcript first); each keeps its own internal order
  const list = [];
  let i = 0;
  let j = 0;
  const atOf = (m) => (Number.isFinite(m?.at) ? m.at : 0);
  while (i < ext.length || j < local.length) {
    if (j >= local.length || (i < ext.length && atOf(ext[i]) <= atOf(local[j]))) list.push(ext[i++]);
    else list.push(local[j++]);
  }
  // v2.4.5: compare full text + key-order-stable normalized meta (a serialized LENGTH missed same-length edits such as
  // durationMs 1200 -> 1500, while plain JSON.stringify would churn on key order). In-memory only, never persisted.
  const same = (a, b) => a.id === b.id && a.role === b.role && a.at === b.at && a.text === b.text && stableStringify(a.meta || {}) === stableStringify(b.meta || {});
  return { list, changed: list.length !== cur.length || list.some((m, k) => !same(m, cur[k])) };
}

/**
 * v2.4.5: deterministic JSON with object keys sorted recursively (arrays keep their order; undefined / function /
 * symbol keys dropped like JSON.stringify; toJSON() honoured). Sorted objects are built on Object.create(null), so a
 * legitimate own "__proto__" key is kept as data and never mutates a prototype; a cycle (an object that is its own
 * ancestor) is written as "[Circular]" instead of overflowing the stack. Shared, non-cyclic references are fine.
 */
export function stableStringify(v) {
  const active = new Set(); // ancestors on the current path only
  const norm = (x, key) => {
    if (x && typeof x === "object" && typeof x.toJSON === "function") x = x.toJSON(key);
    if (!x || typeof x !== "object") return x;
    if (active.has(x)) return "[Circular]";
    active.add(x);
    try {
      if (Array.isArray(x)) return x.map((item, i) => norm(item, String(i)));
      const o = Object.create(null);
      for (const k of Object.keys(x).sort()) {
        const val = norm(x[k], k);
        if (val === undefined || typeof val === "function" || typeof val === "symbol") continue;
        o[k] = val;
      }
      return o;
    } finally { active.delete(x); }
  };
  return JSON.stringify(norm(v, ""));
}

// ==== Folders and paths — where data lives, and which folders are never accepted ====
export function defaultDataDir(env = process.env, platform = process.platform) {
  if (env.HIVEMIND_DESKTOP_DATA_DIR) return env.HIVEMIND_DESKTOP_DATA_DIR;
  if (platform === "win32") return path.join(env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "HivemindDesktop");
  if (platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "HivemindDesktop");
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "HivemindDesktop");
}

export function defaultSwarmStatePath(env = process.env) {
  return env.CLI_SWARM_STATE || path.join(os.homedir(), ".gemini", "config", "cli_swarm_state.json");
}

/** v1.2.26 audit: credential folders that may never be a project folder, an extra folder or hold a project's plan file. */
export const SENSITIVE_FOLDER_SEGMENTS = Object.freeze([".ssh", ".aws", ".gnupg", ".kube", ".azure", ".docker", ".gemini"]);
/** v1.2.26 audit: OS folders (directly under a drive / filesystem root) that may never be a project or extra folder. */
const SYSTEM_TOP_FOLDERS = Object.freeze(process.platform === "win32"
  ? ["windows", "program files", "program files (x86)", "programdata", "$recycle.bin", "system volume information", "recovery"]
  : ["etc", "bin", "sbin", "usr", "boot", "proc", "sys", "dev", "var", "lib", ...(process.platform === "darwin" ? ["system", "library", "private"] : [])]);

const folderKey = (p) => {
  const r = path.resolve(String(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
};
const folderInside = (p, root) => {
  const a = folderKey(p);
  const b = folderKey(root);
  return a === b || a.startsWith(`${b}${path.sep}`);
};

const RESERVED_DEVICE_SEG_RE = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\..*)?$/i;
/** v1.2.26 audit R3: is this UNC host the local machine (localhost, 127.x.x.x, ::1 and its spellings)? */
export function isLoopbackHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0" || h === "::1" || h === "0:0:0:0:0:0:0:1")
    return true;
  if (/^127(?:\.\d{1,3}){0,3}$/.test(h)) return true;
  if (/^0*:(?:0*:)*0*1$/.test(h) || h === "::ffff:127.0.0.1") return true;
  return /^(?:0+:){0,6}:?0*1$/.test(h) && h.includes(":");
}

/**
 * v1.2.26 audit R3: the ONE shared path-shape rule set (cleanPermissionPath in orchestrator.mjs reuses it). Returns a
 * reason string or null. Rejects control characters, Win32 device paths (\\?\, \\.\), UNC paths (only loopback
 * hosts when { allowUnc: true }), drive-relative paths (C:foo), any ':' after the drive prefix (alternate data streams:
 * "x::$INDEX_ALLOCATION"), '..' segments, 8.3 short-name segments (PROGRA~1) and reserved device names.
 */
export function unsafePathShape(raw, { allowUnc = false } = {}) {
  const t = String(raw ?? "");
  if (!t || /[\x00-\x1f\x7f]/.test(t)) return "an invalid path";
  let rest = t;
  if (/^[\\/]{2}/.test(t)) {
    if (/^[\\/]{2}[?.](?:[\\/]|$)/.test(t)) return "a device path";
    if (!allowUnc) return "a network path";
    const host = t.slice(2).split(/[\\/]/)[0];
    if (!host || isLoopbackHost(host) || /^[^\\/]*\.ipv6-literal\.net$/i.test(host)) return "a loopback network path";
    rest = t.slice(2 + host.length);
  } else if (/^[A-Za-z]:/.test(t)) {
    if (!/^[A-Za-z]:(?:[\\/]|$)/.test(t)) return "a drive-relative path";
    rest = t.slice(2);
  }
  if (rest.includes(":")) return "an alternate data stream path";
  for (const seg of rest.split(/[\\/]+/).filter(Boolean)) {
    const bare = seg.replace(/[. ]+$/, "");
    if (seg === "..") return "a parent-folder path";
    if (/~\d/.test(seg)) return "a short (8.3) path name";
    if (bare && RESERVED_DEVICE_SEG_RE.test(bare)) return "a reserved device name";
  }
  return null;
}

/** v1.2.26 audit R3: the resolved real path (junctions / symlinks / short names expanded), or null when unresolvable. */
export function realFolderPath(p) {
  try { return (fs.realpathSync.native || fs.realpathSync)(p); } catch { return null; }
}

/** v1.2.26 audit R3: is abs inside <home>/.gemini/antigravity/{scratch,playground}/<name> (an Antigravity workspace)? */
export function antigravityWorkspaceRest(abs, home = os.homedir()) {
  if (!home) return null;
  for (const kind of ["scratch", "playground"]) {
    const base = path.join(home, ".gemini", "antigravity", kind);
    if (folderInside(abs, base) && folderKey(abs) !== folderKey(base))
      return folderKey(abs).slice(folderKey(base).length + 1).split(/[\\/]+/).filter(Boolean);
  }
  return null;
}

/**
 * v1.2.26 audit: why `folder` may not be used as a project folder (null when it is fine). Blocks filesystem / drive roots,
 * top-level OS folders (C:\Windows, C:\Program Files, /etc, ...), the Windows system root, credential folders anywhere
 * in the path (.ssh, .aws, .gemini, ...), %APPDATA%\Microsoft (DPAPI keys / credentials) and Hivemind's own dataDir
 * (the folder or anything inside it). With { extra: true } (extra folders / plan files) parents of the dataDir and the
 * home folder and its parents are blocked too, so a companion folder can never grant a worker write access to the whole
 * profile or to Hivemind's state.
 * v1.2.26 audit R3: unsafe path shapes (8.3 names, ADS, loopback UNC / admin shares, device paths) are refused, the
 * checks run again on the REAL path (a junction / symlink can't point a harmless name at a protected folder), and a
 * MAIN project folder may live in an Antigravity workspace (~/.gemini/antigravity/{scratch,playground}/<name>).
 */
export function sensitiveFolderReason(folder, opts = {}) {
  return folderReason(folder, opts, 0);
}
function folderReason(folder, { dataDir = null, home = os.homedir(), extra = false, env = process.env } = {}, depth = 0) {
  const raw = String(folder ?? "");
  let shape = unsafePathShape(raw, { allowUnc: true });
  if (!shape && raw) shape = unsafePathShape(path.resolve(raw), { allowUnc: true });
  if (shape === "a short (8.3) path name" && depth === 0) {
    // an 8.3 name that resolves to a real long-name folder is judged by that real folder
    const real = realFolderPath(path.resolve(raw));
    if (real && !/~\d/.test(real)) return folderReason(real, { dataDir, home, extra, env }, depth + 1);
  }
  if (shape) return shape;
  const abs = path.resolve(raw);
  const parsed = path.parse(abs);
  if (parsed.root === abs || parsed.root.replace(/[\\/]+$/, "") === abs.replace(/[\\/]+$/, ""))
    return "a drive / filesystem root";
  const segs = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean).map((s) => s.replace(/[. ]+$/, "").toLowerCase());
  if (segs.length === 1 && SYSTEM_TOP_FOLDERS.includes(segs[0])) return "a system folder";
  for (const sysRoot of [env.SystemRoot, env.windir, env.WINDIR])
    if (sysRoot && folderInside(abs, sysRoot)) return "a system folder";
  // v1.2.26 audit R3: a main project folder in an Antigravity workspace skips the .gemini rule (only for the part below
  // scratch / playground); .gemini itself, its other sub-folders and every extra folder stay blocked
  const agRest = !extra ? antigravityWorkspaceRest(abs, home) : null;
  const credSegs = agRest ? agRest.map((s) => s.replace(/[. ]+$/, "")) : segs;
  if (credSegs.some((s) => SENSITIVE_FOLDER_SEGMENTS.includes(s))) return "a credential folder";
  if (segs.some((s, i) => s === "appdata" && segs[i + 2] === "microsoft")) return "a Windows credential / key folder";
  // a main project folder may CONTAIN the dataDir (e.g. the home folder); an extra folder / plan file may not
  if (dataDir && (folderInside(abs, dataDir) || (extra && folderInside(dataDir, abs))))
    return "Hivemind's own data folder";
  if (extra && home && folderInside(home, abs)) return "the home folder (or a parent of it)";
  if (depth === 0) {
    // v1.2.26 audit R3: re-check the junction / symlink target
    const real = realFolderPath(abs);
    if (real && folderKey(real) !== folderKey(abs)) {
      const realDataDir = dataDir ? (realFolderPath(dataDir) || dataDir) : null;
      return folderReason(real, { dataDir: realDataDir, home, extra, env }, depth + 1);
    }
  }
  return null;
}

// ==== Read and repair — load a damaged file without losing it ====
export function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

/**
 * Read a JSON file with Windows-safe retry on EBUSY / EPERM / EACCES (or transient empty/partial reads during a
 * concurrent external writer such as hive_cli.mjs). Returns null on ENOENT or persistent failure.
 */
export function readJsonWithRetry(p, { retries = 10, delayMs = 25, readImpl = fs.readFileSync, sleepImpl = sleepSync } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const raw = readImpl(p, "utf8");
      const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ""));
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      if (e?.code === "ENOENT") return null;
      // Half-written text counts as busy, not as broken: another program may be saving the file right now.
      const transient = RENAME_RETRY_CODES.includes(e?.code) || e instanceof SyntaxError;
      if (!transient || attempt > retries) return null;
      sleepImpl(delayMs);
    }
  }
}

/**
 * Read a JSON state file, distinguishing "missing" from "corrupt". A corrupt (unparseable / non-object) file is
 * copied to `<file>.<timestamp>.corrupt.bak` before the caller starts fresh, so nothing is ever silently wiped.
 * Returns { data, status: "ok" | "missing" | "corrupt" | "unreadable", backupPath? }.
 */
export function loadJsonWithRecovery(p, { now = Date.now } = {}) {
  let raw;
  try { raw = fs.readFileSync(p, "utf8"); } catch (e) {
    return { data: null, status: e?.code === "ENOENT" ? "missing" : "unreadable", error: String(e?.message || e) };
  }
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (data && typeof data === "object" && !Array.isArray(data)) return { data, status: "ok" };
  } catch { /* corrupt: fall through */ }
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const backupPath = `${p}.${stamp}.corrupt.bak`;
  try { fs.copyFileSync(p, backupPath); } catch (e) { return { data: null, status: "corrupt", backupPath: null, error: String(e?.message || e) }; }
  return { data: null, status: "corrupt", backupPath };
}

const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const hasStringId = (v) => isPlainObject(v) && typeof v.id === "string" && v.id.length > 0;

/**
 * v1.2.26 audit R4: make a loaded state structurally safe. Every projects / threads / workers entry must be an object
 * with a non-empty string id (a null / string / number / id-less entry crashed the constructor - `"x" in "str"` - or any
 * later `.find((t) => t.id ...)`, so the server would not start at all); duplicate ids keep the FIRST record only (a
 * duplicate thread id made deleteThread remove both threads); messages[tid] must be an array of objects. Valid records
 * are never touched. Mutates `state`; returns how many records were dropped / repaired (0 = already clean).
 */
export function repairStateShape(state) {
  let n = 0;
  for (const k of ["projects", "threads", "workers"]) {
    const seen = new Set();
    const out = [];
    for (const v of state[k]) {
      if (!hasStringId(v) || seen.has(v.id)) {
        n++;
        continue;
      }
      seen.add(v.id);
      out.push(v);
    }
    state[k] = out;
  }
  for (const [tid, list] of Object.entries(state.messages)) {
    if (!Array.isArray(list)) {
      state.messages[tid] = [];
      n++;
      continue;
    }
    const clean = list.filter(isPlainObject);
    if (clean.length !== list.length) {
      n += list.length - clean.length;
      state.messages[tid] = clean;
    }
  }
  if (!Array.isArray(state.order)) {
    state.order = [];
    n++;
  } else {
    const clean = state.order.filter((x) => typeof x === "string");
    if (clean.length !== state.order.length) {
      n += state.order.length - clean.length;
      state.order = clean;
    }
  }
  return n;
}

export const STALE_WORKER_STATUSES = Object.freeze(["working", "queued", "starting"]);

// ==== Bee history — how many finished bees are kept, and how much of each ====
// ---------------------------------------------------------------- v1.2.30 unlimited finished bee history
/**
 * Ceiling for state.workers. Finished bee history used to be cut to the newest 200 records on every upsert; v1.2.30
 * raised it to 25,000, which let state.json grow without bound (each record can hold 64 KB of output). v1.3.35 keeps
 * the newest 500: past that, the oldest FINISHED records are dropped (never a live / queued one, never a chat message).
 */
export const WORKER_HISTORY_MAX = 500; // v1.3.35: was 25_000 (state.json bloat); live / queued bees are never dropped
export const WORKER_TIME_FIELDS = Object.freeze(["startedAt", "endedAt", "finishedAt", "updatedAt", "queuedAt"]);
/** A worker timestamp (epoch ms number, digit string or ISO string) as epoch ms; 0 when missing / unparseable. */
export function workerTimeMs(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v !== "string" || !v.trim()) return 0;
  const t = v.trim();
  const n = /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : Date.parse(t);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
/** When a bee finished (endedAt, else finishedAt, updatedAt, startedAt) as epoch ms; the Bees panel sorts on this. */
export function workerFinishedMs(w) {
  return workerTimeMs(w?.endedAt) || workerTimeMs(w?.finishedAt) || workerTimeMs(w?.updatedAt) || workerTimeMs(w?.startedAt);
}
/**
 * Convert parseable string timestamps on worker records to epoch ms numbers (numbers are left exactly as they are,
 * unparseable strings are left untouched), and fill a missing endedAt from finishedAt. Mutates; returns the number
 * of records changed (0 for an all-numeric state).
 */
export function normalizeWorkerTimes(workers) {
  let n = 0;
  for (const w of Array.isArray(workers) ? workers : []) {
    if (!isPlainObject(w)) continue;
    let changed = false;
    for (const k of WORKER_TIME_FIELDS) {
      if (typeof w[k] !== "string") continue;
      const ms = workerTimeMs(w[k]);
      if (ms) {
        w[k] = ms;
        changed = true;
      }
    }
    if (w.endedAt == null && typeof w.finishedAt === "number") {
      w.endedAt = w.finishedAt;
      changed = true;
    }
    if (changed) n++;
  }
  return n;
}
/** Max persisted compact steps per worker record in state.json (live streaming keeps full steps in memory). */
export const WORKER_PERSIST_STEPS_MAX = 60;
/** Max persisted output chars per worker record in state.json (64 KB; full output stays in memory). */
export const WORKER_PERSIST_OUTPUT_MAX = 64 * 1024;
const WORKER_STEP_TEXT_MAX = 400;
const BLOAT_STEP_TYPES = new Set(["text_delta", "delta", "text"]);

/** Compact one worker record for disk persistence in state.json without mutating the in-memory object. */
export function compactWorkerForDisk(w) {
  if (!isPlainObject(w)) return w;
  let out = w;
  const copy = () => (out === w ? (out = { ...w }) : out);
  if (typeof w.output === "string" && w.output.length > WORKER_PERSIST_OUTPUT_MAX) {
    const headN = 16 * 1024;
    const omitted = w.output.length - WORKER_PERSIST_OUTPUT_MAX;
    const marker = `\n…[${omitted} chars truncated on disk]…\n`;
    const tailN = Math.max(1024, WORKER_PERSIST_OUTPUT_MAX - headN - marker.length);
    const c = copy();
    c.output = `${w.output.slice(0, headN)}${marker}${w.output.slice(-tailN)}`;
    c.outputTruncated = true;
    c.outputChars = w.output.length;
  }
  if (Array.isArray(w.steps)) {
    const totalCount = Math.max(Number(w.stepCount) || 0, w.steps.length);
    const filtered = [];
    for (const s of w.steps) {
      if (!s || typeof s !== "object") continue;
      if (BLOAT_STEP_TYPES.has(s.type)) continue;
      const item = { ...s };
      if (typeof item.text === "string" && item.text.length > WORKER_STEP_TEXT_MAX)
        item.text = `${item.text.slice(0, WORKER_STEP_TEXT_MAX)}…`;
      if (typeof item.detail === "string" && item.detail.length > WORKER_STEP_TEXT_MAX)
        item.detail = `${item.detail.slice(0, WORKER_STEP_TEXT_MAX)}…`;
      if (typeof item.summary === "string" && item.summary.length > WORKER_STEP_TEXT_MAX)
        item.summary = `${item.summary.slice(0, WORKER_STEP_TEXT_MAX)}…`;
      filtered.push(item);
    }
    const compact = filtered.slice(-WORKER_PERSIST_STEPS_MAX);
    const c = copy();
    c.steps = compact;
    c.stepCount = totalCount;
  }
  return out;
}

// ==== Work that waits — update resume, plan runs and quota pauses ====
/** v2.1.4 pause-for-update: a persisted auto-resume payload older than this is ignored on boot (never replays stale work). */
export const UPDATE_RESUME_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const UPDATE_RESUME_PROTOCOLS = ["full_tilt", "normal", "wind_down", "end_now"];
const clipStr = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
const plainOptions = (o) => (isPlainObject(o) ? {
  ...(o.webSearch === true ? { webSearch: true } : {}),
  ...(o.deepResearch === true ? { deepResearch: true } : {}),
  ...(o.scheduled === true ? { scheduled: true } : {}),
} : {});
const jsonCopy = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return {}; } };

/**
 * v2.1.4: normalize the one-shot update auto-resume payload
 * { v: 1, at, reason, protocol, version, threads: [{ threadId, turns: [{ text, options }], bees: [...], queued: [...] }] }.
 * Returns null when there is nothing (valid) to resume.
 */
export function normalizeUpdateResume(raw, threads = null) {
  if (!isPlainObject(raw) || !Array.isArray(raw.threads)) return null;
  const validThreads = Array.isArray(threads) ? new Set(threads.map((t) => t?.id).filter(Boolean)) : null;
  const out = [];
  for (const t of raw.threads.slice(0, 200)) {
    if (!isPlainObject(t) || typeof t.threadId !== "string" || !t.threadId || t.threadId === "__proto__") continue;
    if (validThreads && !validThreads.has(t.threadId)) continue;
    const turns = (Array.isArray(t.turns) ? t.turns : []).filter((x) => isPlainObject(x) && typeof x.text === "string" && x.text.trim())
      .slice(0, 20).map((x) => ({
        text: x.text.slice(0, 200_000),
        options: plainOptions(x.options),
        ...(x.stage === "review" ? { stage: "review" } : {}),
      }));
    const bees = (Array.isArray(t.bees) ? t.bees : []).filter((b) => isPlainObject(b) && typeof b.task === "string" && b.task.trim())
      .slice(0, 40).map((b) => ({
        task: b.task.slice(0, 20_000), name: clipStr(b.name, 80), taskType: clipStr(b.taskType, 40), providerId: clipStr(b.providerId, 80),
        model: clipStr(b.model, 120), readOnly: b.readOnly === true, state: b.state === "interrupted" ? "interrupted" : "not_started",
      }));
    const queued = (Array.isArray(t.queued) ? t.queued : []).filter((q) => isPlainObject(q) && typeof q.text === "string")
      .slice(0, 50).map((q) => ({
        text: q.text.slice(0, 200_000), prompt: typeof q.prompt === "string" ? q.prompt.slice(0, 200_000) : q.text.slice(0, 200_000),
        meta: isPlainObject(q.meta) ? jsonCopy(q.meta) : {}, options: isPlainObject(q.options) ? jsonCopy(q.options) : {},
        ...(q.bypassHold === true ? { bypassHold: true } : {}),
      }));
    if (!turns.length && !bees.length && !queued.length) continue;
    out.push({ threadId: t.threadId, turns, bees, queued, held: t.held === true });
  }
  const protocol = UPDATE_RESUME_PROTOCOLS.includes(raw.protocol) ? raw.protocol : null;
  if (!out.length) return null;
  return {
    v: 1,
    at: Number.isFinite(Number(raw.at)) && Number(raw.at) > 0 ? Number(raw.at) : Date.now(),
    reason: raw.reason === "restart_now" ? "restart_now" : "graceful",
    protocol,
    version: clipStr(raw.version, 60) || null,
    threads: out,
  };
}

/**
 * v2.3 whole-plan Start Work (WRK-12): one persisted plan-run controller per project
 * ({ [projectId]: { projectId, threadId, active, status, currentWaveTitle, attemptsOnWave, zeroProgressPasses,
 * lastOpenCount, lastDone, startedAt, updatedAt, reason } }). "Armed" statuses keep auto-advancing at turn exit;
 * "paused" (Wind Down) waits for Start; "paused_on_restart" / "completed" / "stopped" are inactive records.
 */
export const PLAN_RUN_STATUSES = Object.freeze(["running", "waiting", "quota_paused", "paused", "paused_on_restart", "completed", "stopped"]);
export const PLAN_RUN_ARMED = Object.freeze(["running", "waiting", "quota_paused"]);
const planInt = (v, min, max, dflt) => (Number.isInteger(v) && v >= min && v <= max ? v : dflt);
export function normalizePlanRun(raw, projectId = null) {
  if (!isPlainObject(raw)) return null;
  const pid = typeof projectId === "string" && projectId ? projectId : clipStr(raw.projectId, 120);
  const threadId = clipStr(raw.threadId, 120);
  if (!pid || !threadId) return null;
  const status = PLAN_RUN_STATUSES.includes(raw.status) ? raw.status : "stopped";
  const at = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : Date.now());
  return {
    projectId: pid, threadId,
    active: raw.active === true && (PLAN_RUN_ARMED.includes(status) || status === "paused"),
    status,
    currentWaveTitle: clipStr(raw.currentWaveTitle, 300),
    attemptsOnWave: planInt(raw.attemptsOnWave, 0, 99, 1),
    zeroProgressPasses: planInt(raw.zeroProgressPasses, 0, 99, 0),
    lastOpenCount: planInt(raw.lastOpenCount, 0, 100_000, 0),
    lastDone: planInt(raw.lastDone, 0, 100_000, 0),
    startedAt: at(raw.startedAt), updatedAt: at(raw.updatedAt),
    reason: clipStr(raw.reason, 300),
  };
}
/**
 * Normalize the persisted planRuns map. boot: an app restart NEVER resumes auto-advancing on its own - every run that
 * was armed (or paused by Wind Down) loads as { active: false, status: "paused_on_restart" } until Start / a Start timer.
 */
export function normalizePlanRuns(raw, { projects = null, threads = null, boot = false } = {}) {
  if (!isPlainObject(raw)) return {};
  const validProjects = Array.isArray(projects) ? new Set(projects.map((p) => p?.id).filter(Boolean)) : null;
  const validThreads = Array.isArray(threads) ? new Set(threads.map((t) => t?.id).filter(Boolean)) : null;
  const out = {};
  for (const [pid, entry] of Object.entries(raw)) {
    if (typeof pid !== "string" || !pid || pid === "__proto__") continue;
    if (validProjects && !validProjects.has(pid)) continue;
    const run = normalizePlanRun(entry, pid);
    if (!run || (validThreads && !validThreads.has(run.threadId))) continue;
    if (boot && (run.active || PLAN_RUN_ARMED.includes(run.status)))
      Object.assign(run, { active: false, status: "paused_on_restart", reason: "app restarted - click Start to continue" });
    out[pid] = run;
  }
  return out;
}

/** Normalize persisted quotaPaused map ({ [threadId]: { text, options, at, reason, taskTypes } }). */
export function normalizeQuotaPaused(raw, threads = null) {
  if (!isPlainObject(raw)) return {};
  const validThreads = Array.isArray(threads) ? new Set(threads.map((t) => t?.id).filter(Boolean)) : null;
  const out = {};
  for (const [tid, entry] of Object.entries(raw)) {
    if (typeof tid !== "string" || !tid || tid === "__proto__") continue;
    if (validThreads && !validThreads.has(tid)) continue;
    if (!isPlainObject(entry) || typeof entry.text !== "string" || !entry.text.trim()) continue;
    const opts = isPlainObject(entry.options) ? {
      ...(entry.options.webSearch === true ? { webSearch: true } : {}),
      ...(entry.options.deepResearch === true ? { deepResearch: true } : {}),
    } : {};
    const taskTypes = Array.isArray(entry.taskTypes)
      ? [...new Set(entry.taskTypes.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 40)))].slice(0, 12)
      : [];
    out[tid] = {
      text: entry.text.slice(0, 20_000),
      options: opts,
      at: Number.isFinite(Number(entry.at)) && Number(entry.at) > 0 ? Number(entry.at) : Date.now(),
      reason: typeof entry.reason === "string" ? entry.reason.slice(0, 240) : "",
      ...(taskTypes.length ? { taskTypes } : {}),
    };
  }
  return out;
}

/** Drop the oldest finished records once the list passes `max` (live / queued bees are never dropped). Returns how many. */
export function capWorkerHistory(state, max = WORKER_HISTORY_MAX) {
  const list = state.workers;
  if (!Array.isArray(list) || list.length <= max) return 0;
  const over = list.length - max;
  const drop = new Set(list.filter((w) => !STALE_WORKER_STATUSES.includes(w?.status))
    .sort((a, b) => workerFinishedMs(a) - workerFinishedMs(b)).slice(0, over));
  state.workers = list.filter((w) => !drop.has(w));
  return drop.size;
}

// ---- Short bee names ----
// Worker ids (w_mxkojsg3_0_zxrg) are for code only. Every bee gets a short readable name: the Queen's own "name"
// (2-3 plain words, max 24 chars) or one generated from its task type plus a number ("Fix bee 2").
export const BEE_NAME_MAX = 24;
export const BEE_TASK_LABELS = Object.freeze({
  code: "Code", fix: "Fix", build: "Build", test: "Test", read_heavy: "Reader", web_research: "Research",
  summarize: "Summary", boilerplate: "Draft", queen: "Queen", plan: "Plan", review: "Review", scout: "Scout", read: "Scout", audit: "Audit",
});
const ID_LIKE_RE = /^(?:w|queen|direct|run|q)_[\w-]*$|^[a-z0-9]{8,}(?:_[a-z0-9]+)+$/i;
/** Sanitise a bee name: plain letters / digits / spaces / - ' &, at most 3 words and 24 chars. null when unusable. */
export function cleanBeeName(v) {
  if (typeof v !== "string") return null;
  if (ID_LIKE_RE.test(v.trim())) return null; // never a raw worker id
  const words = v.normalize("NFKC").replace(/[^\p{L}\p{N} '&-]+/gu, " ").replace(/\s+/g, " ").trim().split(" ").filter(Boolean).slice(0, 3);
  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > BEE_NAME_MAX) break;
    out = next;
  }
  if (!out && words[0]) out = words[0].slice(0, BEE_NAME_MAX);
  return /\p{L}/u.test(out) ? out : null;
}
/** "<Task> bee" for a task type ("Fix bee", "Research bee"); unknown types read "Worker bee". */
export function beeNameBase(taskType) { return `${BEE_TASK_LABELS[taskType] || "Worker"} bee`; }
/** Next generated name for a thread: "<Task> bee <n>" numbered per thread and task type. */
export function nextBeeName(workers, threadId, taskType) {
  const base = beeNameBase(taskType);
  const re = new RegExp(`^${base} (\\d+)$`);
  let n = 0;
  for (const w of Array.isArray(workers) ? workers : []) {
    if (!w || w.threadId !== threadId) continue;
    const m = re.exec(String(w.name || ""));
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `${base} ${n + 1}`;
}
/**
 * Readable name for an old worker record without one (never its id): Direct chats use their model label, bees get
 * "<Task> bee <n>" where n is the dispatch index stored in the id (w_<time>_<index>_<rand>) plus one.
 */
export function legacyBeeName(w) {
  if (!w || typeof w !== "object") return "Worker bee";
  if (w.role === "queen") return "Queen Bee";
  if (w.role === "direct") return String(w.modelLabel || "").replace(/\s+/g, " ").trim().slice(0, 40) || "Direct chat";
  const idx = /^w_[a-z0-9]+_(\d+)_/i.exec(String(w.id || ""));
  return idx ? `${beeNameBase(w.taskType)} ${Number(idx[1]) + 1}` : beeNameBase(w.taskType);
}

// ==== Safe writes — a power cut or a virus scanner never leaves half a file ====
/** Transient Windows sharing violations (antivirus / indexer / another reader holding the target open). */
export const RENAME_RETRY_CODES = Object.freeze(["EPERM", "EBUSY", "EACCES"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) { Atomics.wait(sleepBuf, 0, 0, ms); }

/**
 * fs.renameSync with a Windows-safe retry loop: up to `retries` extra attempts, `delayMs` apart, on EPERM / EBUSY /
 * EACCES. Any other error (or the last transient one) is thrown. Returns the number of attempts made.
 */
export function renameWithRetry(src, dst, { retries = 15, delayMs = 40, renameImpl = fs.renameSync, sleepImpl = sleepSync } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      renameImpl(src, dst);
      return attempt;
    } catch (e) {
      if (!RENAME_RETRY_CODES.includes(e?.code) || attempt > retries) throw e;
      sleepImpl(delayMs);
    }
  }
}

/** Atomic write: temp file in the same folder, then rename (with retry) over the target. */
export function writeFileAtomic(p, data, renameOpts = {}) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  // Write + fsync the temp file BEFORE the rename, so a power cut can never leave a renamed-but-empty state file.
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, data, null, "utf8");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  try {
    renameWithRetry(tmp, p, renameOpts);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function writeJsonAtomic(p, obj, renameOpts) { writeFileAtomic(p, JSON.stringify(obj, null, 2), renameOpts); }

/** v2.5.1: the few window settings the Rust shell needs before the server is up (state.json is frozen in SQLite mode). */
export const SHELL_SETTINGS_FILE = "shell-settings.json";
const shellSettingsOf = (settings) => ({
  hardwareAcceleration: settings?.hardwareAcceleration !== false,
  closeToTray: settings?.closeToTray !== false,
});
/** Atomically write <dataDir>/shell-settings.json (short bounded Windows rename retry). Throws when it cannot. */
export function writeShellSettingsAtomic(dataDir, settings, renameOpts = { retries: 5, delayMs: 20 }) {
  const doc = { schema: 1, ...shellSettingsOf(settings), v2Migrated: true, updatedAt: Date.now() };
  writeJsonAtomic(path.join(dataDir, SHELL_SETTINGS_FILE), doc, renameOpts);
  return doc;
}

// ---- state.json and its last good copy ----
/** Suffix of the rolling last-good copy of state.json (refreshed at most once per LAST_GOOD_INTERVAL_MS). */
export const LAST_GOOD_SUFFIX = ".last-good.bak";
export const LAST_GOOD_INTERVAL_MS = 5 * 60 * 1000;
/** Marker written by v2.0 after a verified SQLite migration; v1.x refuses to load/overwrite stale state.json when present. */
export const V2_MARKER_FILE = "v2_migrated.marker";

/**
 * Before a new state.json replaces the current one, copy the current file to `<file>.last-good.bak` when that copy is
 * missing or older than `intervalMs`. Only a file that still parses as a JSON object is copied, so a corrupt primary
 * never overwrites a good backup. Best effort: never throws. Returns true when a copy was made.
 */
export function refreshLastGoodBackup(p, { now = Date.now, intervalMs = LAST_GOOD_INTERVAL_MS } = {}) {
  const bak = `${p}${LAST_GOOD_SUFFIX}`;
  try {
    if (!fs.existsSync(p)) return false;
    let age = Infinity;
    try { age = now() - fs.statSync(bak).mtimeMs; } catch { age = Infinity; }
    if (age >= 0 && age < intervalMs) return false;
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    writeFileAtomic(bak, raw);
    return true;
  } catch { return false; }
}

/** state.json is written compact (no indentation): the same data at a fraction of the bytes on every save. */
export function writeStateJsonAtomic(p, obj, { renameOpts, now, intervalMs } = {}) {
  const data = JSON.stringify(obj);
  refreshLastGoodBackup(p, { now, intervalMs });
  writeFileAtomic(p, data, renameOpts);
}

/** v1.2.7: placeholder titles a thread's first user message replaces (case-insensitive, trimmed). */
export const PLACEHOLDER_TITLES = Object.freeze(["new chat", "untitled", "untitled chat", ""]);
export const AUTO_TITLE_MAX = 60;
/** v1.2.7 pure: a short single-line thread title from a user message (slash commands / headings dropped, <= 60 chars). */
export function autoTitleFrom(text, max = AUTO_TITLE_MAX) {
  const line = String(text ?? "").split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").replace(/^(\/[a-z][\w-]*\s+)+/i, "").trim()).find(Boolean) || "";
  const t = line.replace(/\s+/g, " ").trim();
  if (!t) return "";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
export const isPlaceholderTitle = (title) => PLACEHOLDER_TITLES.includes(String(title ?? "").trim().toLowerCase());
const newId = (prefix) => `${prefix}_${crypto.randomBytes(5).toString("hex")}`;

// ==== Chat helpers — sessions, pinned model, usage, reviews and search ====

/** CLIs whose native session HMD resumes on the next turn of the same thread. v2.4.1 (WRK-17): agy too (its
 * `--conversation` resume already served Direct chats), so a Fast Coordinator thread stays on its own warm session. */
export const CLI_SESSION_RUNNERS = Object.freeze(["claude", "codex", "agy"]);
/** A CLI session id is a short opaque token (uuid-like); anything else is never passed to a command line. */
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{3,199}$/;
/** v2.5.0: a model id recorded with a native CLI session (thread.cliSessionModels). */
export const SESSION_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,119}$/;

// ---- Pinned Direct model ----

/**
 * Direct model chats keep their OWN native CLI session per runner under thread.cliSessions["direct:<runner>"], apart
 * from the Queen's cliSessions[runner], so a Claude session id is never resumed by Codex (or by the Queen) and back.
 */
export const DIRECT_SESSION_RUNNERS = Object.freeze(["claude", "codex", "agy"]);
export const directSessionKey = (runner) => (DIRECT_SESSION_RUNNERS.includes(runner) ? `direct:${runner}` : null);
const isSessionKey = (k) => CLI_SESSION_RUNNERS.includes(k) || DIRECT_SESSION_RUNNERS.some((r) => k === `direct:${r}`);

const DIRECT_MODEL_RE = /^[A-Za-z0-9._:@/-]{1,120}$/;
export const DIRECT_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh"]);
/**
 * thread.directModel: null (= 👑 Queen Bee / Hive mode) or { providerId, model, label, effort }. Strict shape check
 * (the server additionally checks the pick against the live model catalog). model "" = that CLI's own default model;
 * a model id never starts with "-". Throws on anything else.
 */
export function normalizeDirectModel(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== "object" || Array.isArray(v)) throw new Error("directModel must be null or an object");
  const providerId = v.providerId;
  if (typeof providerId !== "string" || !DIRECT_PROVIDER_RE.test(providerId))
    throw new Error("directModel.providerId is invalid");
  const model = v.model == null ? "" : v.model;
  if (typeof model !== "string" || (model !== "" && (!DIRECT_MODEL_RE.test(model) || model.startsWith("-"))))
    throw new Error("directModel.model is invalid");
  const label = typeof v.label === "string" ? v.label.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 80) : "";
  const effort = v.effort == null ? null : v.effort;
  if (effort !== null && !DIRECT_EFFORTS.includes(effort))
    throw new Error(`directModel.effort must be one of ${DIRECT_EFFORTS.join(", ")}`);
  return { providerId, model, label: label || model || providerId, effort };
}

const tokenCount = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : 0);
/** Normalize a turn's real usage ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd }) or null. */
export function normalizeUsage(u) {
  if (!u || typeof u !== "object") return null;
  const out = { inputTokens: tokenCount(u.inputTokens), outputTokens: tokenCount(u.outputTokens), cacheReadTokens: tokenCount(u.cacheReadTokens), cacheWriteTokens: tokenCount(u.cacheWriteTokens) };
  const cost = Number(u.costUsd);
  if (u.costUsd != null && Number.isFinite(cost) && cost >= 0) out.costUsd = Math.round(cost * 1e6) / 1e6;
  const ctx = tokenCount(u.contextTokens); // v1.2.13: the last model call's own context window (see runners.usageContextTokens)
  if (ctx) out.contextTokens = ctx;
  else if (u.cumulative === true)
    out.cumulative = true; // v2.1.7: multi-step cumulative sum (never a single-call window)
  return out.inputTokens || out.outputTokens || out.cacheReadTokens || out.cacheWriteTokens || out.costUsd ? out : null;
}

export const REVIEW_VERDICTS = Object.freeze(["approve", "revise", "reject"]);
/** One Review Council scorecard: { seat, score (0-10 | null), verdict, notes, reviewer, at } or null. */
export function normalizeReview(r) {
  if (!r || typeof r !== "object") return null;
  const verdict = REVIEW_VERDICTS.includes(String(r.verdict || "").toLowerCase()) ? String(r.verdict).toLowerCase() : null;
  const s = Number(r.score);
  const score = r.score != null && r.score !== "" && Number.isFinite(s) ? Math.max(0, Math.min(10, Math.round(s * 10) / 10)) : null;
  if (!verdict && score == null) return null;
  return {
    seat: String(r.seat || "queen").slice(0, 60), score, verdict: verdict || (score >= 7 ? "approve" : score >= 4 ? "revise" : "reject"),
    notes: String(r.notes || "").replace(/\s+/g, " ").trim().slice(0, 600), reviewer: String(r.reviewer || "Queen Bee").slice(0, 60),
    at: Number.isFinite(Number(r.at)) && Number(r.at) > 0 ? Number(r.at) : Date.now(),
  };
}

// ---- Studio settings and hidden department chats (HST-01, HST-06) ----
/**
 * v2.6.0 Studio: department threads (kind "dept") hold a Lead's private conversation. They are ordinary stored threads
 * (getThread / getMessages / saving / backups see them), but never a chat the user browses: every user-facing list
 * (state payload, search, sidebar, thread index, thread pickers, companion, auto-resume) goes through this predicate.
 */
/**
 * v2.10.0 (ACT-03) An action card whose live record is gone (restart, restored backup, forked chat): the permission to
 * apply it lived in memory only, so a waiting card is over and a finished one keeps its receipt without Undo.
 */
export function settleAppAction(a) {
  if (!a || typeof a !== "object") return a;
  if (a.state === "pending") return { ...a, state: "expired", undo: false };
  if (a.state === "applying") return { ...a, state: "unclear", undo: false };
  return a.undo ? { ...a, undo: false } : a;
}

export const isUserVisibleThread = (t) => Boolean(t) && t.kind !== "dept";

export const STUDIO_WORKSPACES = Object.freeze(["isolated_worktrees", "in_place_checkpointed"]);
export const STUDIO_PRESET_IDS = Object.freeze(["game_dev", "desktop_app", "web_app", "blank"]);
export const DEFAULT_PROJECT_STUDIO = Object.freeze({ enabled: false, workspace: "isolated_worktrees", presetId: null, memoryEnabled: true, honeyClimbEnabled: false, everBuzzEnabled: false, sharedPaths: Object.freeze([]) });
const STUDIO_FLAGS = ["enabled", "memoryEnabled", "honeyClimbEnabled", "everBuzzEnabled"];
const MAX_SHARED_PATHS = 200;

/** v2.6.0: project.studio merged over `prev`. strict (a user edit) throws on a bad value; otherwise it is dropped. */
export function normalizeProjectStudio(raw, { prev = null, strict = false } = {}) {
  const out = { ...DEFAULT_PROJECT_STUDIO, sharedPaths: [], ...(prev || {}) };
  if (!isPlainObject(raw)) {
    if (strict) throw new Error("studio must be an object");
    return out;
  }
  const bad = (msg) => { if (strict) throw new Error(msg); };
  if (strict)
    for (const k of Object.keys(raw))
      if (!Object.hasOwn(DEFAULT_PROJECT_STUDIO, k)) bad(`unknown studio setting: ${k.slice(0, 40)}`);
  for (const k of STUDIO_FLAGS)
    if (k in raw) { if (typeof raw[k] === "boolean") out[k] = raw[k]; else bad(`studio.${k} must be true or false`); }
  if ("workspace" in raw) {
    if (STUDIO_WORKSPACES.includes(raw.workspace)) out.workspace = raw.workspace;
    else bad(`studio.workspace must be one of ${STUDIO_WORKSPACES.join(", ")}`);
  }
  if ("presetId" in raw) {
    if (raw.presetId === null || STUDIO_PRESET_IDS.includes(raw.presetId)) out.presetId = raw.presetId;
    else bad("unknown studio preset");
  }
  if ("sharedPaths" in raw) {
    if (!Array.isArray(raw.sharedPaths) || raw.sharedPaths.length > MAX_SHARED_PATHS) bad(`studio.sharedPaths must be a list of at most ${MAX_SHARED_PATHS} paths`);
    else {
      const list = [];
      for (const p of raw.sharedPaths) {
        const n = normalizeDeptPath(p);
        if (n.ok) list.push(n.path); else bad(`studio.sharedPaths: ${n.message}`);
      }
      out.sharedPaths = [...new Set(list)];
    }
  }
  return out;
}

export const SEARCH_MIN_CHARS = 2;
export const SEARCH_MAX_RESULTS = 40;
/**
 * In-memory full-text scan over message bodies. Every space-separated word must occur in the message (case-insensitive).
 * Returns [{ threadId, threadTitle, projectId, importedFrom, messageId, messageIndex, role, at, snippet, matchStart,
 * matchLength }] (snippet offsets point at the first word's match inside `snippet`), newest threads first.
 */
export function searchMessages(state, q, { limit = SEARCH_MAX_RESULTS, perThread = 3, snippetChars = 160 } = {}) {
  const query = String(q ?? "").trim().toLowerCase().slice(0, 200);
  if (query.length < SEARCH_MIN_CHARS) return [];
  const words = query.split(/\s+/).filter(Boolean);
  const max = Math.max(1, Math.min(SEARCH_MAX_RESULTS * 5, Number(limit) || SEARCH_MAX_RESULTS));
  const threads = (state?.threads || []).filter(isUserVisibleThread).sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  const out = [];
  for (const t of threads) {
    const msgs = state.messages?.[t.id] || [];
    let n = 0;
    for (let i = msgs.length - 1; i >= 0 && n < perThread; i--) {
      const m = msgs[i];
      const text = String(m?.text || "");
      const low = text.toLowerCase();
      if (!words.every((w) => low.includes(w))) continue;
      const at = low.indexOf(words[0]);
      const half = Math.max(20, Math.floor((snippetChars - words[0].length) / 2));
      const start = Math.max(0, at - half);
      const raw = text.slice(start, Math.min(text.length, at + words[0].length + half));
      const lead = start > 0 ? "…" : "";
      const collapsed = raw.replace(/\s/g, " ");
      out.push({
        threadId: t.id, threadTitle: String(t.title || "Untitled"), projectId: t.projectId || null, importedFrom: t.importedFrom || null,
        messageId: m.id || null, messageIndex: i, role: m.role, at: Number(m.at) || null,
        snippet: `${lead}${collapsed}${start + raw.length < text.length ? "…" : ""}`, matchStart: lead.length + (at - start), matchLength: words[0].length,
      });
      n++;
      if (out.length >= max) return out;
    }
  }
  return out;
}

// ==== Settings rules — defaults and limits; damaged values fall back, new ones are checked ====
// This app never sends external telemetry and never reads the Claude account file (no telemetry switch exists).
// Data-backed defaults (Milestone 3): 6 parallel workers / 3 concurrent claude.exe / 5 s cooldown, protected by the
// hardware anti-lockup guards (minFreeRamGb / maxGpuPct / maxVramPct / singleHeavyTask) enforced before every start.
export const PERMISSION_MODES = ["turbo", "review", "readonly"];

/** v1.2.2 settings.context ({ autoCompactAt: "auto" | 1M | 500K | 400K | 300K }; a legacy 200K loads as 300K). Throws on bad values. */
export const DEFAULT_CONTEXT_SETTINGS = Object.freeze({ autoCompactAt: "auto" });
export function normalizeContextSettings(patch = {}, base = DEFAULT_CONTEXT_SETTINGS) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw new Error("context settings must be an object");
  const out = { ...DEFAULT_CONTEXT_SETTINGS, ...(base || {}) };
  for (const k of Object.keys(patch)) if (k !== "autoCompactAt") throw new Error(`unknown context setting '${k}'`);
  if ("autoCompactAt" in patch) out.autoCompactAt = normalizeAutoCompact(patch.autoCompactAt);
  return out;
}
export const DEFAULT_SAFETY = Object.freeze({
  defaultPermissionMode: "turbo",
  claudeMaxConcurrent: 3, claudeCooldownSec: 5, claudeApiKeyMode: false, preferSafePoolsForLoops: false,
  maxParallelWorkers: 6, localMaxConcurrent: 1, minFreeRamGb: 6, maxCpuPct: 95, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true,
  useGitWorktrees: true, // v1.2.5 Wave 3: isolated git worktrees for parallel writable bees (safe no-op outside git)
  workerStallSec: 360, queenStallSec: 240, // v1.2.34 silence watchdog: kill a CLI run with no output for this long (0 = off)
  workerMaxSec: 1800, queenMaxSec: 900, // v2.8.3 (WRK-24) hard run ceiling in awake time (0 = off); same values in runners.mjs
});

/** Integer ranges for every numeric safety setting: [min, max]. */
export const SAFETY_RANGES = Object.freeze({
  claudeMaxConcurrent: [1, 10], claudeCooldownSec: [0, 120], maxParallelWorkers: [1, 12], localMaxConcurrent: [1, 4],
  minFreeRamGb: [2, 32], maxCpuPct: [50, 100], maxGpuPct: [50, 100], maxVramPct: [50, 100],
});

/** v1.2.34 silence watchdog ranges (seconds): 0 = off, otherwise [min, max]. */
export const STALL_RANGES = Object.freeze({ workerStallSec: [60, 3600], queenStallSec: [60, 1800] });

/** v2.8.3 (WRK-24) hard run ceilings (seconds): 0 = off; any other number is moved into [min, max]. */
export const RUN_CEILING_RANGES = Object.freeze({ workerMaxSec: [300, 14_400], queenMaxSec: [180, 7200] });

const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/** settings.localModel: "" = auto-pick, otherwise the exact local model name to use. */
export function normalizeLocalModel(v) {
  if (typeof v !== "string") throw new Error("localModel must be a string (\"\" = auto-pick)");
  const s = v.trim();
  if (s.length > 200 || /[\r\n]/.test(s)) throw new Error("localModel must be a single line of at most 200 characters");
  return s;
}

/** Validate + merge a safety patch. Throws on bad values (never silently clamps user input, except the run ceilings). */
export function normalizeSafety(patch = {}, base = DEFAULT_SAFETY) {
  const out = { ...DEFAULT_SAFETY, ...base };
  if (patch && Object.hasOwn(patch, "defaultPermissionMode")) {
    if (!PERMISSION_MODES.includes(patch.defaultPermissionMode)) throw new Error("invalid defaultPermissionMode");
    out.defaultPermissionMode = patch.defaultPermissionMode;
  }
  if (patch == null || typeof patch !== "object") throw new Error("safety must be an object");
  if ("claudeMaxConcurrent" in patch) {
    const n = patch.claudeMaxConcurrent;
    const [lo, hi] = SAFETY_RANGES.claudeMaxConcurrent;
    if (!intIn(n, lo, hi)) throw new Error(`claudeMaxConcurrent must be an integer >= ${lo} and <= ${hi}`);
    out.claudeMaxConcurrent = n;
  }
  if ("claudeCooldownSec" in patch) {
    const n = patch.claudeCooldownSec;
    const [lo, hi] = SAFETY_RANGES.claudeCooldownSec;
    if (!intIn(n, lo, hi)) throw new Error(`claudeCooldownSec must be an integer >= ${lo} and <= ${hi}`);
    out.claudeCooldownSec = n;
  }
  for (const k of ["maxParallelWorkers", "localMaxConcurrent", "minFreeRamGb", "maxCpuPct", "maxGpuPct", "maxVramPct"]) {
    if (!(k in patch)) continue;
    const [lo, hi] = SAFETY_RANGES[k];
    if (!intIn(patch[k], lo, hi)) throw new Error(`${k} must be an integer from ${lo} to ${hi}`);
    out[k] = patch[k];
  }
  for (const [k, [lo, hi]] of Object.entries(STALL_RANGES)) {
    if (!(k in patch)) continue;
    if (patch[k] !== 0 && !intIn(patch[k], lo, hi))
      throw new Error(`${k} must be 0 (off) or an integer from ${lo} to ${hi}`);
    out[k] = patch[k];
  }
  // v2.8.3: a run ceiling is clamped, not refused: the only wrong choice is one that ends healthy bees after seconds
  for (const [k, [lo, hi]] of Object.entries(RUN_CEILING_RANGES)) {
    if (!(k in patch)) continue;
    const n = patch[k];
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0)
      throw new Error(`${k} must be 0 (off) or a number of seconds from ${lo} to ${hi}`);
    out[k] = n === 0 ? 0 : Math.min(hi, Math.max(lo, Math.round(n)));
  }
  for (const k of ["claudeApiKeyMode", "preferSafePoolsForLoops", "singleHeavyTask", "useGitWorktrees"]) {
    if (k in patch) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be true or false`);
      out[k] = patch[k];
    }
  }
  for (const k of Object.keys(out)) if (!(k in DEFAULT_SAFETY)) delete out[k]; // drop unknown keys
  return out;
}

export const PALETTES = Object.freeze(["obsidian", "amber", "emerald", "sakura", "amethyst", "cyan", "light"]);
export const VOICE_MODES = Object.freeze(["realtime", "local"]);
export const REALTIME_MODELS = Object.freeze(["gpt-realtime-mini", "gpt-realtime"]);
/** Push-to-talk keys (KeyboardEvent.code values). */
export const PTT_KEY_RE = /^(Space|F(?:[1-9]|1[0-2])|Control(?:Left|Right)|Alt(?:Left|Right)|Shift(?:Left|Right)|Backquote|Key[A-Z])$/;
// v1.2.34: Voice Engine (spoken replies) + Dictation Engine (speech-to-text) switchers. ttsEngine "gpt" == mode "realtime";
// every other voice engine runs in mode "local". Offline engines need a one-time model download (server/voice_models.mjs).
export const TTS_ENGINES = Object.freeze(["edge", "kokoro", "piper", "windows", "gpt"]);
export const READ_ALOUD_ENGINES = Object.freeze(["match", "openai", "edge", "kokoro", "piper", "windows"]);
export const STT_ENGINES = Object.freeze(["parakeet", "whisper", "zipformer", "moonshine", "windows"]);
export const EDGE_VOICE_ID_RE = /^[a-z]{2,3}-[A-Z]{2}(?:-[A-Za-z]+)?-[A-Za-z]+Neural$/;
export const DEFAULT_VOICE = Object.freeze({ mode: "realtime", realtimeModel: "gpt-realtime-mini", pushToTalk: true, pushToTalkKey: "Space", autoMuteSec: 20, ttsEngine: "gpt", readAloudEngine: "match", sttEngine: "windows", edgeVoice: "en-US-EmmaMultilingualNeural", inputDeviceId: "", autoReadAloud: false, singleAudioAutoPause: true });
/** v1.2.34: keep mode and ttsEngine consistent (GPT Voice <-> realtime). */
const syncVoiceMode = (out) => {
  out.mode = out.ttsEngine === "gpt" ? "realtime" : "local";
  return out;
};
export const VOICE_AUTO_MUTE_RANGE = Object.freeze([5, 300]);

/** Bring a stored (possibly Milestone 2) voice object onto the Milestone 3 shape without throwing. */
export function migrateVoice(v = {}) {
  const out = { ...DEFAULT_VOICE };
  if (!v || typeof v !== "object") return out;
  if (v.mode === "openai" || v.mode === "realtime") out.mode = "realtime";
  else if (v.mode === "local") out.mode = "local";
  if (REALTIME_MODELS.includes(v.realtimeModel)) out.realtimeModel = v.realtimeModel;
  if (typeof v.pushToTalk === "boolean") out.pushToTalk = v.pushToTalk;
  if (typeof v.pushToTalkKey === "string" && PTT_KEY_RE.test(v.pushToTalkKey)) out.pushToTalkKey = v.pushToTalkKey;
  if (Number.isInteger(v.autoMuteSec))
    out.autoMuteSec = Math.max(VOICE_AUTO_MUTE_RANGE[0], Math.min(VOICE_AUTO_MUTE_RANGE[1], v.autoMuteSec));
  // v1.2.34: a pre-1.2.34 "local" user keeps the Windows voice they had; "realtime" stays GPT Voice.
  out.ttsEngine = TTS_ENGINES.includes(v.ttsEngine) ? v.ttsEngine : (out.mode === "local" ? "windows" : "gpt");
  if (READ_ALOUD_ENGINES.includes(v.readAloudEngine)) out.readAloudEngine = v.readAloudEngine;
  if (STT_ENGINES.includes(v.sttEngine)) out.sttEngine = v.sttEngine;
  if (typeof v.edgeVoice === "string" && EDGE_VOICE_ID_RE.test(v.edgeVoice)) out.edgeVoice = v.edgeVoice;
  const rawDev = typeof v.inputDeviceId === "string" ? v.inputDeviceId : (typeof v.voiceInputDeviceId === "string" ? v.voiceInputDeviceId : null);
  if (rawDev != null && rawDev.length <= 256 && !/[\u0000-\u001f\u007f]/.test(rawDev))
    out.inputDeviceId = rawDev.trim();
  if (typeof v.autoReadAloud === "boolean") out.autoReadAloud = v.autoReadAloud;
  if (typeof v.singleAudioAutoPause === "boolean") out.singleAudioAutoPause = v.singleAudioAutoPause;
  return syncVoiceMode(out);
}
export const DEFAULT_COUNCIL = Object.freeze({ seats: Object.freeze(["fable", "codex", "gemini"]), quick: Object.freeze(["codex"]) });
/** The default council seats of every version before v2.6.0 (server/council.mjs reads them as "never customized"). */
const LEGACY_COUNCIL_SEATS = "fable,codex,gclaude";

const idList = (v, name) => {
  if (!Array.isArray(v) || v.length > 12 || !v.every((x) => typeof x === "string" && /^[\w:.-]{1,64}$/.test(x)))
    throw new Error(`${name} must be a list of provider ids`);
  return [...new Set(v)];
};

// v2.0.0 Phase 5B: chat-backdrop AI head (mirrors AI_HEAD_MODES / HEAD_PALETTES in web/honeycomb_head.js)
export const AI_HEAD_MODES = Object.freeze(["off", "2d", "3d"]);
export const AI_HEAD_PALETTES = Object.freeze(["obsidianGold", "electricCyan", "queenRuby", "emeraldPulse", "warmGold", "frostWhite", "modelSync"]);
// v2.0.0 Phase 5C: "custom" = the user's own dot / gap-glow colours on the default titanium body
export const AI_HEAD_PALETTE_CHOICES = Object.freeze([...AI_HEAD_PALETTES, "custom"]);
export const AI_HEAD_MATERIALS = Object.freeze(["brushedMetal", "glossy", "matte", "frostedGlass", "clearGlass"]);
export const AI_HEAD_GLOW_DEFAULT = 80;
export const normalizeAiHeadMode = (v) => (AI_HEAD_MODES.includes(v) ? v : "off");
export const normalizeAiHeadPalette = (v) => (AI_HEAD_PALETTE_CHOICES.includes(v) ? v : "obsidianGold");
export const normalizeAiHeadMaterial = (v) => (AI_HEAD_MATERIALS.includes(v) ? v : "brushedMetal");
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
/** "" (= use the preset colour) or a lowercase "#rrggbb"; anything else -> "". */
export const normalizeAiHeadColor = (v) => (typeof v === "string" && HEX_COLOR.test(v.trim()) ? v.trim().toLowerCase() : "");
/** Glow intensity percentage: finite numbers are clamped to 0..100 and rounded; anything else -> 80. */
export const normalizeAiHeadGlowIntensity = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.max(0, Math.min(100, v))) : AI_HEAD_GLOW_DEFAULT);
export const normalizeAiHeadBreathingWave = (v) => (typeof v === "boolean" ? v : true);

/** Validate the UI-level settings added in Milestone 2. Throws on bad values. Returns a clean patch. */
export function normalizeUiSettings(patch = {}, cur = {}) {
  const out = {};
  if ("style" in patch) {
    if (!STYLES.includes(patch.style)) throw new Error(`style must be one of ${STYLES.join(", ")}`);
    out.style = patch.style;
  }
  if ("palette" in patch) {
    if (!PALETTES.includes(patch.palette)) throw new Error(`palette must be one of ${PALETTES.join(", ")}`);
    out.palette = patch.palette;
  }
  if ("displayName" in patch) {
    if (typeof patch.displayName !== "string" || patch.displayName.length > 40 || /[\r\n<>]/.test(patch.displayName))
      throw new Error("displayName must be a short single line");
    out.displayName = patch.displayName.trim();
  }
  if ("metricsEnabled" in patch) { if (typeof patch.metricsEnabled !== "boolean") throw new Error("metricsEnabled must be true or false"); out.metricsEnabled = patch.metricsEnabled; }
  for (const k of Object.keys(DEFAULT_WINDOW_SETTINGS)) {
    if (k in patch) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be true or false`);
      out[k] = patch[k];
    }
  }
  // v1.2.3 Wave 2: Discord-style keybinds (strict: unknown actions / malformed shortcuts are refused).
  if ("keybinds" in patch) out.keybinds = normalizeKeybinds(patch.keybinds);
  // v1.2.3 Wave 3: Welcome Quick Tour flag + custom chat-import folders.
  if ("tourCompleted" in patch) { if (typeof patch.tourCompleted !== "boolean") throw new Error("tourCompleted must be true or false"); out.tourCompleted = patch.tourCompleted; }
  if ("chatImportDirs" in patch) out.chatImportDirs = normalizeChatImportDirs(patch.chatImportDirs, cur.chatImportDirs);
  if ("aiHeadMode" in patch) { if (!AI_HEAD_MODES.includes(patch.aiHeadMode)) throw new Error(`aiHeadMode must be one of ${AI_HEAD_MODES.join(", ")}`); out.aiHeadMode = patch.aiHeadMode; }
  if ("aiHeadPalette" in patch) { if (!AI_HEAD_PALETTE_CHOICES.includes(patch.aiHeadPalette)) throw new Error(`aiHeadPalette must be one of ${AI_HEAD_PALETTE_CHOICES.join(", ")}`); out.aiHeadPalette = patch.aiHeadPalette; }
  if ("aiHeadMaterial" in patch) { if (!AI_HEAD_MATERIALS.includes(patch.aiHeadMaterial)) throw new Error(`aiHeadMaterial must be one of ${AI_HEAD_MATERIALS.join(", ")}`); out.aiHeadMaterial = patch.aiHeadMaterial; }
  for (const k of ["aiHeadPrimaryColor", "aiHeadSecondaryColor", "aiHeadDotColor", "aiHeadGlowColor"]) {
    if (!(k in patch)) continue;
    const v = patch[k];
    if (v !== "" && !(typeof v === "string" && HEX_COLOR.test(v.trim())))
      throw new Error(`${k} must be "" or a #rrggbb colour`);
    out[k] = normalizeAiHeadColor(v);
  }
  if ("aiHeadGlowIntensity" in patch) {
    if (typeof patch.aiHeadGlowIntensity !== "number" || !Number.isFinite(patch.aiHeadGlowIntensity))
      throw new Error("aiHeadGlowIntensity must be a number from 0 to 100");
    out.aiHeadGlowIntensity = normalizeAiHeadGlowIntensity(patch.aiHeadGlowIntensity); // out-of-range values are clamped
  }
  if ("aiHeadBreathingWave" in patch) { if (typeof patch.aiHeadBreathingWave !== "boolean") throw new Error("aiHeadBreathingWave must be true or false"); out.aiHeadBreathingWave = patch.aiHeadBreathingWave; }
  // v1.3.18: First-Time Setup flag (Options › General › Run First-Time Setup re-opens the wizard any time)
  if ("onboarding" in patch) out.onboarding = normalizeOnboarding(patch.onboarding, { strict: true });
  if ("voice" in patch) {
    const v = patch.voice;
    const base = migrateVoice(cur.voice || {});
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("voice must be an object");
    for (const k of Object.keys(v)) {
      if (/key$/i.test(k) && k !== "pushToTalkKey")
        throw new Error("voice API keys are never stored in settings (use the secure key store: POST /api/voice/key)");
    }
    if ("mode" in v) {
      if (!VOICE_MODES.includes(v.mode)) throw new Error(`voice.mode must be one of ${VOICE_MODES.join(", ")}`);
      base.mode = v.mode;
    }
    // v1.2.34: an old client that only sends mode still flips GPT Voice on / off; an explicit ttsEngine wins.
    if ("mode" in v && !("ttsEngine" in v)) {
      if (v.mode === "realtime") base.ttsEngine = "gpt"; else if (base.ttsEngine === "gpt") base.ttsEngine = "windows";
    }
    if ("ttsEngine" in v) {
      if (!TTS_ENGINES.includes(v.ttsEngine))
        throw new Error(`voice.ttsEngine must be one of ${TTS_ENGINES.join(", ")}`);
      base.ttsEngine = v.ttsEngine;
    }
    if ("readAloudEngine" in v) {
      if (!READ_ALOUD_ENGINES.includes(v.readAloudEngine))
        throw new Error(`voice.readAloudEngine must be one of ${READ_ALOUD_ENGINES.join(", ")}`);
      base.readAloudEngine = v.readAloudEngine;
    }
    if ("sttEngine" in v) {
      if (!STT_ENGINES.includes(v.sttEngine))
        throw new Error(`voice.sttEngine must be one of ${STT_ENGINES.join(", ")}`);
      base.sttEngine = v.sttEngine;
    }
    if ("edgeVoice" in v) {
      if (typeof v.edgeVoice !== "string" || !EDGE_VOICE_ID_RE.test(v.edgeVoice))
        throw new Error("voice.edgeVoice must be an Edge neural voice id such as en-US-EmmaMultilingualNeural");
      base.edgeVoice = v.edgeVoice;
    }
    syncVoiceMode(base);
    if ("realtimeModel" in v) {
      if (!REALTIME_MODELS.includes(v.realtimeModel))
        throw new Error(`voice.realtimeModel must be one of ${REALTIME_MODELS.join(", ")}`);
      base.realtimeModel = v.realtimeModel;
    }
    if ("pushToTalk" in v) {
      if (typeof v.pushToTalk !== "boolean") throw new Error("voice.pushToTalk must be true or false");
      base.pushToTalk = v.pushToTalk;
    }
    if ("pushToTalkKey" in v) {
      if (typeof v.pushToTalkKey !== "string" || !PTT_KEY_RE.test(v.pushToTalkKey))
        throw new Error("voice.pushToTalkKey must be a key code such as Space, F8 or ControlRight");
      base.pushToTalkKey = v.pushToTalkKey;
    }
    if ("autoMuteSec" in v) {
      const [lo, hi] = VOICE_AUTO_MUTE_RANGE;
      if (!intIn(v.autoMuteSec, lo, hi)) throw new Error(`voice.autoMuteSec must be an integer from ${lo} to ${hi}`);
      base.autoMuteSec = v.autoMuteSec;
    }
    if ("inputDeviceId" in v || "voiceInputDeviceId" in v) {
      const raw = "inputDeviceId" in v ? v.inputDeviceId : v.voiceInputDeviceId;
      if (raw == null || raw === "") base.inputDeviceId = "";
      else if (typeof raw === "string" && raw.length <= 256 && !/[\u0000-\u001f\u007f]/.test(raw))
        base.inputDeviceId = raw.trim();
      else throw new Error("voice.inputDeviceId must be a valid device id string");
    }
    if ("autoReadAloud" in v) {
      if (typeof v.autoReadAloud !== "boolean") throw new Error("voice.autoReadAloud must be true or false");
      base.autoReadAloud = v.autoReadAloud;
    }
    if ("singleAudioAutoPause" in v) {
      if (typeof v.singleAudioAutoPause !== "boolean")
        throw new Error("voice.singleAudioAutoPause must be true or false");
      base.singleAudioAutoPause = v.singleAudioAutoPause;
    }
    out.voice = base;
  }
  if ("council" in patch) {
    const c = patch.council;
    const base = { seats: [...DEFAULT_COUNCIL.seats], quick: [...DEFAULT_COUNCIL.quick], ...(cur.council || {}) };
    if (!c || typeof c !== "object") throw new Error("council must be an object");
    if ("seats" in c) {
      const seats = idList(c.seats, "council.seats"); // Settings always sends the whole block: only a real change is a choice
      if (cur.council && [...seats].sort().join() !== [...idList(base.seats, "council.seats")].sort().join())
        out.councilSeatsUserEdited = true;
      base.seats = seats;
    }
    if ("quick" in c) base.quick = idList(c.quick, "council.quick");
    out.council = base;
  }
  // v1.1: visual & surface customizer + FlexLayout docking profiles (both validated strictly, partial patches merge).
  if ("appearance" in patch) out.appearance = normalizeAppearance(patch.appearance, migrateAppearance(cur.appearance));
  if ("layout" in patch) out.layout = normalizeLayout(patch.layout, migrateLayout(cur.layout));
  return out;
}

// ==== First start — the state of a brand-new profile (DAT-04) ====
function freshState() {
  return {
    version: 1,
    contextSchema: FULL_CONTEXT_SCHEMA,
    settings: {
      syncAntigravity: false,
      localEndpoints: [],
      cliOverrides: {},
      enabled: {},
      style: "minimal",
      palette: "obsidian",
      displayName: "",
      metricsEnabled: false,
      voice: { ...DEFAULT_VOICE },
      council: { seats: [...DEFAULT_COUNCIL.seats], quick: [...DEFAULT_COUNCIL.quick] }, councilSeatsUserEdited: false,
      appearance: migrateAppearance(null),
      // v1.2.30 global background mode + folder slideshow; v1.3.x whole-zone backgrounds (legacy per-panel map kept, never rendered)
      bgMode: "none", bgSlideshow: { ...DEFAULT_SLIDESHOW }, panelBackgrounds: {}, zoneBackgrounds: {}, projectBackgrounds: {}, threadBackgrounds: {},
      layout: defaultLayout(),
      localModel: "",
      safety: { ...DEFAULT_SAFETY },
      // v2.4.4 (BRW-04): remembered agent browser approvals (origin / download only; password / purchase never stored)
      browserApprovals: normalizeBrowserApprovals(null),
      // v1.2: skills / rules / MCP servers are ON unless listed; HMD UI plugins are OFF unless listed.
      extensions: normalizeExtensions(null),
      // v1.2.2: Context Window Meter auto-compact threshold.
      context: { ...DEFAULT_CONTEXT_SETTINGS },
      // v1.2.3 Wave 2: keybinds + close to tray / tray notifications / start with Windows.
      keybinds: defaultKeybinds(),
      keybindDefaultsSeen: [...LATER_DEFAULT_IDS], // v1.2.31: later defaults already offered (fresh installs get all)
      ...DEFAULT_WINDOW_SETTINGS,
      // v1.2.3 Wave 3: the Welcome Quick Tour opens once on first launch; extra chat-import folders per CLI.
      tourCompleted: false,
      chatImportDirs: { ...DEFAULT_CHAT_IMPORT_DIRS },
      aiHeadMode: "off", aiHeadPalette: "obsidianGold", aiHeadMaterial: "brushedMetal", // v2.0.0 Phase 5B/5D: off until the user turns it on
      aiHeadPrimaryColor: "", aiHeadSecondaryColor: "", aiHeadDotColor: "", aiHeadGlowColor: "", aiHeadGlowIntensity: 80, aiHeadBreathingWave: true, // v2.0.0 Phase 5C ("" = preset colour)
      // v1.2.18 Wave 4: Smart Capability Routing (on by default) + the "Remember my choice" defaults per capability.
      smartRouting: true,
      capabilityDefaults: {},
      // v1.2.19: Tab-to-accept next-prompt suggestions piggybacked on Queen / Direct replies (zero extra AI calls).
      promptSuggestions: true,
      // v1.2.22: login CLIs whose "Sign in needed" reminder the user muted (re-opened from Model Controls / Recheck).
      mutedSignInClis: [],
      // v1.2.28: per-seat Default model pins (Settings › CLI Paths & Local Models). Empty = follow the latest flagship.
      modelPins: {},
      // v2.5.0: Settings › CLI & Model Updates — online model auto-refresh (default ON) and local model reconcile (default
      // ON); both are independent of the opt-in CLI auto-update toggle (cli_watcher_state.json, default OFF).
      autoRefreshModels: true,
      autoReconcileLocal: true,
      // v1.2.29: optional per-seat Plan label overrides shown in the usage / model card tooltips (see server/plan_detect.mjs)
      planLabels: {},
      // v1.2.29: Start Work / Stop Work timers (see server/work_timers.mjs)
      workTimers: normalizeWorkTimers(null),
      // v1.2.30: Queen Bee quota protection - bulky reads / audits go to a cheap read-only Scout bee first
      autoDelegateReads: true,
      // v2.8.0: match the Claude model to the task (Sonnet 5.5 / Opus 5.5 / Opus 5.6), and try the seats that suit a Studio
      // department's specialty before the user's own model order
      smartModelTiering: true,
      specialtyRouting: true,
      // v1.2.32 Queen speed: routine turns run on the Fast Coordinator slot (taskModels.coordinator); OFF = Deep Queen always
      fastCoordinatorEnabled: true,
      taskModels: normalizeTaskModels(null),
      // Offline spelling suggestions & live chat auto-correct (personal words stay in <dataDir>/state.json only)
      spellAutoCorrect: true,
      spellCheck: true, // v1.3.26: Hivemind's own red underlines in the chat boxes (native WebView2 spellcheck stays off there)
      spellDictionary: [],
      spellLearned: {}, // learned auto-corrections { typo: correction } from right-click spelling picks
      // v2.3 Settings › Chat Links: what a left-click on each type of chat link does (validated allowlist, web/link_click.js)
      linkClick: { ...LINK_CLICK_DEFAULTS },
      // v2.8.4 local image generator: on / off + defaults (null = the generator's own config.json). Its folder is machine-local.
      localImage: { ...DEFAULT_LOCAL_IMAGE_SETTINGS },
    },
    protocol: "normal",
    protocolUpdatedAt: 0,
    order: [...DEFAULT_ORDER],
    priorities: {},
    projects: [],
    threads: [],
    messages: {},
    workers: [],
    quotaPaused: {},
    planRuns: {}, // v2.3 whole-plan Start Work controllers, keyed by projectId (normalizePlanRuns)
    activeProjectId: null,
  };
}

/** The settings of a brand-new profile: the list of keys the chat's registry has to know (ACT-01). */
export const freshSettings = () => freshState().settings;

// ==== More settings rules — pictures, spelling, sign-in bar, model choices ====
/** v2.8.4 settings.localImage: { enabled, steps, width, height }; null = use config.json. strict: throw instead of dropping. */
export const DEFAULT_LOCAL_IMAGE_SETTINGS = Object.freeze({ enabled: true, steps: null, width: null, height: null });
const LOCAL_IMAGE_RANGES = Object.freeze({ steps: [1, 30], width: [256, 1536], height: [256, 1536] });
export function normalizeLocalImageSettings(patch, base = DEFAULT_LOCAL_IMAGE_SETTINGS, { strict = false } = {}) {
  const obj = (v) => v && typeof v === "object" && !Array.isArray(v);
  const out = { ...DEFAULT_LOCAL_IMAGE_SETTINGS };
  const merge = (src, hard) => {
    for (const [k, v] of Object.entries(src)) {
      if (k === "enabled") {
        if (typeof v === "boolean") out.enabled = v;
        else if (hard) throw new Error("localImage.enabled must be true or false");
        continue;
      }
      const range = Object.hasOwn(LOCAL_IMAGE_RANGES, k) ? LOCAL_IMAGE_RANGES[k] : null;
      if (!range) {
        if (hard) throw new Error(`localImage: unknown setting "${String(k).slice(0, 40)}"`);
        continue;
      }
      if (v === null || v === "") out[k] = null;
      else if (typeof v === "number" && Number.isInteger(v) && v >= range[0] && v <= range[1]) out[k] = v;
      else if (hard) throw new Error(`localImage.${k} must be a whole number from ${range[0]} to ${range[1]}`);
    }
  };
  if (obj(base)) merge(base, false);
  if (obj(patch)) merge(patch, strict);
  else if (patch != null && strict)
    throw new Error("localImage must be an object of { enabled, steps, width, height }");
  return out;
}

const SPELL_WORD_RE = /^[a-z][a-z'-]{0,63}$/;
const SPELL_DICT_MAX = 2000;
export function normalizeSpellWord(w) {
  if (typeof w !== "string") return "";
  const s = w.trim().replace(/\u2019/g, "'").toLowerCase();
  return SPELL_WORD_RE.test(s) ? s : "";
}
/** Personal spelling dictionary (deduplicated lowercase words, saved in <dataDir>/state.json only). */
export function normalizeSpellDictionary(v, { strict = false } = {}) {
  if (!Array.isArray(v)) {
    if (strict) throw new Error("spellDictionary must be a list of words");
    return [];
  }
  if (strict && v.length > SPELL_DICT_MAX) throw new Error(`spellDictionary supports at most ${SPELL_DICT_MAX} words`);
  const out = [];
  const seen = new Set();
  for (const item of v) {
    const w = normalizeSpellWord(item);
    if (!w) {
      if (strict) throw new Error("spellDictionary entries must be valid words");
      continue;
    }
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
    if (out.length >= SPELL_DICT_MAX) break;
  }
  return out;
}

/**
 * Learned auto-corrections (typo -> correction, both lowercase words; saved in <dataDir>/state.json only).
 * Same-word pairs are dropped. strict: anything invalid throws (PATCH /api/settings -> 400); lenient drops it.
 */
export function normalizeSpellLearned(v, { strict = false } = {}) {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    if (strict) throw new Error("spellLearned must be an object of typo: correction pairs");
    return {};
  }
  const entries = Object.entries(v);
  if (strict && entries.length > SPELL_DICT_MAX) throw new Error(`spellLearned supports at most ${SPELL_DICT_MAX} pairs`);
  const out = new Map();
  for (const [rawTypo, rawFix] of entries) {
    const typo = normalizeSpellWord(rawTypo);
    const fix = normalizeSpellWord(rawFix);
    if (!typo || !fix || typo === fix) {
      if (strict) throw new Error("spellLearned entries must be two different valid words");
      continue;
    }
    out.delete(typo);
    out.set(typo, fix);
    if (out.size >= SPELL_DICT_MAX) break;
  }
  return Object.fromEntries(out);
}

/**
 * v1.2.22: settings.mutedSignInClis - a deduplicated list of SIGNIN_CLIS names. strict: a non-array or an unknown name
 * throws (PATCH /api/settings -> 400); lenient (loading a saved state): anything invalid is dropped.
 */
export function normalizeMutedSignInClis(v, { strict = false } = {}) {
  if (!Array.isArray(v)) {
    if (strict) throw new Error("mutedSignInClis must be an array of CLI names");
    return [];
  }
  const out = [];
  for (const x of v) {
    if (typeof x !== "string" || !SIGNIN_CLIS.includes(x)) {
      if (strict) throw new Error(`mutedSignInClis: unknown CLI (use ${SIGNIN_CLIS.join(", ")})`);
      continue;
    }
    if (!out.includes(x)) out.push(x);
  }
  return out;
}

/**
 * v1.2.28: settings.modelPins - { <CLI seat id>: <model id> }. Keys must be catalog CLI seats (never a local server,
 * never __proto__ & co.); "" / null removes a pin; a model id follows the Direct-model rule and never starts with "-".
 * strict: anything invalid throws (PATCH /api/settings -> 400); lenient (loading a saved state): it is dropped.
 */
export function normalizeModelPins(v, { strict = false } = {}) {
  const fail = (msg) => { if (strict) throw new Error(msg); };
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    fail("modelPins must be an object of { seat: modelId }");
    return {};
  }
  const out = {};
  for (const k of Object.keys(v)) {
    if (!Object.hasOwn(PROVIDER_CATALOG, k) || !PROVIDER_CATALOG[k].cli) {
      fail(`modelPins: unknown CLI seat '${String(k).slice(0, 32)}'`);
      continue;
    }
    const x = v[k];
    if (x === "" || x === null) continue;
    if (typeof x !== "string" || !DIRECT_MODEL_RE.test(x) || x.startsWith("-")) { fail(`modelPins.${k}: invalid model id`); continue; }
    out[k] = x;
  }
  return out;
}

/**
 * v1.2.30: settings.taskModels - per-task routing slots { scout: { providerId, model, effort } }. A missing / null / ""
 * slot falls back to its default (scout = Claude Code Sonnet 5.5 Medium). providerId is any Direct-model provider id
 * (catalog seat or local server), model follows the Direct-model rule ("" = the seat's own default model), effort is
 * low / medium / high / xhigh or null. strict: anything invalid throws (PATCH /api/settings -> 400); lenient (loading a
 * saved state): an invalid slot is reset to its default.
 */
export function normalizeTaskModels(v, { strict = false, base = null } = {}) {
  const fail = (msg) => { if (strict) throw new Error(msg); };
  const out = {};
  for (const k of TASK_MODEL_SLOTS) out[k] = { ...((base && base[k]) || DEFAULT_TASK_MODELS[k]) };
  if (v == null) return out;
  if (typeof v !== "object" || Array.isArray(v) || ![Object.prototype, null].includes(Object.getPrototypeOf(v))) {
    fail("taskModels must be an object of { slot: { providerId, model, effort } }");
    return out;
  }
  for (const k of Object.keys(v)) {
    if (!TASK_MODEL_SLOTS.includes(k)) {
      fail(`taskModels: unknown slot '${String(k).slice(0, 32)}' (use ${TASK_MODEL_SLOTS.join(", ")})`);
      continue;
    }
    const x = v[k];
    if (x === null || x === "") {
      out[k] = { ...DEFAULT_TASK_MODELS[k] };
      continue;
    }
    if (!x || typeof x !== "object" || Array.isArray(x)) {
      fail(`taskModels.${k} must be { providerId, model, effort }`);
      out[k] = { ...DEFAULT_TASK_MODELS[k] };
      continue;
    }
    const pid = x.providerId, model = x.model ?? "", effort = x.effort ?? null;
    if (typeof pid !== "string" || !DIRECT_PROVIDER_RE.test(pid) || pid === "__proto__") {
      fail(`taskModels.${k}.providerId: invalid provider id`);
      out[k] = { ...DEFAULT_TASK_MODELS[k] };
      continue;
    }
    if (typeof model !== "string" || (model !== "" && (!DIRECT_MODEL_RE.test(model) || model.startsWith("-")))) {
      fail(`taskModels.${k}.model: invalid model id`);
      out[k] = { ...DEFAULT_TASK_MODELS[k] };
      continue;
    }
    if (effort !== null && !MODEL_EFFORTS.includes(effort)) {
      fail(`taskModels.${k}.effort: use ${MODEL_EFFORTS.join(", ")} or null`);
      out[k] = { ...DEFAULT_TASK_MODELS[k] };
      continue;
    }
    out[k] = { providerId: pid, model, effort };
  }
  return out;
}

// ---- Seats that no longer exist ----

/** Provider seats removed in later versions (v1.2.4: the standalone Gemini CLI). Google Gemini / Neon (`gemini`, agy) stays. */
export const REMOVED_PROVIDER_IDS = Object.freeze(["gemini_cli"]);

/**
 * v1.2.4 backward-compat: strip removed seats from a loaded state (order, priorities). setupPreset.selectedClis loses the
 * old installer id "gemini" via normalizeSetupPreset (PRESET_CLI_KEYS no longer lists it). Mutates + returns `st`.
 */
export function stripRemovedProviders(st) {
  if (!st || typeof st !== "object") return st;
  if (Array.isArray(st.order)) st.order = st.order.filter((id) => !REMOVED_PROVIDER_IDS.includes(id));
  if (st.priorities && typeof st.priorities === "object")
    for (const id of REMOVED_PROVIDER_IDS) delete st.priorities[id];
  const set = st.settings && typeof st.settings === "object" ? st.settings : null;
  if (set?.enabled && typeof set.enabled === "object") for (const id of REMOVED_PROVIDER_IDS) delete set.enabled[id];
  if (set?.cliOverrides && typeof set.cliOverrides === "object")
    delete set.cliOverrides.gemini; // the removed standalone `gemini` binary
  return st;
}

// ==== Installer choices — read once after an install ====
// ------------------------------------------------ v1.2.1 installer preset (NSIS "Select Installed AI CLIs" page)

/** File the Windows installer writes into the data folder (%APPDATA%\HivemindDesktop on Windows). */
export const INSTALLER_PRESET_FILE = "installer_preset.json";
/** CLI ids the installer page can select (plus the separate `localModels` boolean). */
export const PRESET_CLI_KEYS = Object.freeze(["agy", "claude", "codex", "qwen", "copilot", "aider", "opencode"]);
/** Installer CLI id -> the routable provider seats it powers. `local` = the installer's localModels checkbox. */
export const PRESET_PROVIDER_MAP = Object.freeze({
  agy: Object.freeze(["gclaude", "gemini"]), claude: Object.freeze(["claude", "fable"]), codex: Object.freeze(["codex"]),
  qwen: Object.freeze(["qwen"]), copilot: Object.freeze(["copilot"]),
  aider: Object.freeze(["aider"]), opencode: Object.freeze(["opencode"]), local: Object.freeze(["ollama", "lmstudio"]),
});

/** Browser ids the Windows installer's "Import Browser Data" page can select (v1.3.16). */
export const PRESET_BROWSER_KEYS = Object.freeze(["chrome", "edge", "opera_gx", "opera", "brave", "vivaldi", "firefox"]);

function normalizePresetBrowserImport(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const browsers = Array.isArray(v.browsers)
    ? PRESET_BROWSER_KEYS.filter((k) => v.browsers.includes(k))
    : [];
  return {
    browsers,
    bookmarks: v.bookmarks !== false,
    history: v.history !== false,
  };
}

/**
 * Validate a parsed installer preset. Returns { selectedClis, localModels, applied, chatImport?, browserImport? } or null when unusable.
 * v1.2.3: optional chatImport { claude, codex, antigravity } folder paths from the "Import Chats from Other CLIs" page;
 * v1.3.16: optional browserImport { browsers, bookmarks, history } from the "Import Browser Data" page.
 */
export function parseInstallerPreset(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.selectedClis)) return null;
  const selectedClis = PRESET_CLI_KEYS.filter((k) => raw.selectedClis.includes(k)); // known ids only, canonical order, deduped
  const out = { selectedClis, localModels: raw.localModels === true, applied: raw.applied === true };
  if (raw.upgrade === true)
    out.upgrade = true; // v1.2.3: in-place upgrade -> keep the user's routing, apply chatImport only
  if (raw.chatImport && typeof raw.chatImport === "object" && !Array.isArray(raw.chatImport))
    out.chatImport = migrateChatImportDirs(raw.chatImport);
  const bimp = normalizePresetBrowserImport(raw.browserImport);
  if (bimp && bimp.browsers.length && (bimp.bookmarks || bimp.history)) out.browserImport = bimp;
  return out;
}

/** installer_preset.json text: UTF-16LE with BOM (v1.2.3 installer, keeps non-ASCII folder names) or UTF-8. */
export function decodePresetText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  return buf.toString("utf8");
}

/** setupPreset.chatImport: { sources, imported, skipped, pending } (null when malformed). */
function normalizePresetChatImport(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
  return {
    sources: Array.isArray(v.sources) ? IMPORT_SOURCES.filter((s) => v.sources.includes(s)) : [],
    imported: n(v.imported), skipped: n(v.skipped), pending: v.pending === true,
  };
}

/** Sanitize a stored state.setupPreset (null when absent / malformed). */
export function normalizeSetupPreset(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || !Array.isArray(v.selectedClis)) return null;
  return {
    selectedClis: PRESET_CLI_KEYS.filter((k) => v.selectedClis.includes(k)),
    localModels: v.localModels === true,
    appliedAt: Number.isFinite(v.appliedAt) ? v.appliedAt : 0,
    dismissed: v.dismissed === true,
    ...(normalizePresetChatImport(v.chatImport) ? { chatImport: normalizePresetChatImport(v.chatImport) } : {}),
  };
}

/**
 * One-time application of <dataDir>/installer_preset.json. Selected CLIs move to the front of the routing order and
 * are never left on SAVE; every provider the user did NOT select is set to SAVE (never auto-routed). The file is then
 * rewritten with "applied": true, so later launches never touch the user's own priority / order edits again.
 * Never throws: returns { status: "missing" | "invalid" | "already_applied" | "applied", ... }.
 */
export function applyInstallerPreset(store, { presetPath = path.join(store.dataDir, INSTALLER_PRESET_FILE), now = Date.now } = {}) {
  let text;
  try {
    text = decodePresetText(fs.readFileSync(presetPath));
  } catch (e) {
    return { status: e?.code === "ENOENT" ? "missing" : "invalid", error: e?.code || "unreadable" };
  }
  let raw = null;
  try { raw = JSON.parse(text.replace(/^﻿/, "")); } catch { return { status: "invalid", error: "not valid JSON" }; }
  const preset = parseInstallerPreset(raw);
  if (!preset) return { status: "invalid", error: "selectedClis missing" };
  if (preset.applied) return { status: "already_applied" };

  const selectedProviders = new Set([...preset.selectedClis, ...(preset.localModels ? ["local"] : [])].flatMap((k) => PRESET_PROVIDER_MAP[k]));
  const st = store.state;
  const appliedAt = now();
  // v1.2.3: an in-place upgrade ("upgrade":true) or an install over an already-configured profile (setupPreset exists)
  // never touches the user's own routing priorities / order and never brings a dismissed setup bar back: only the
  // chat-import folders below are applied. Fresh installs apply the selected CLIs / local models as before.
  const keepUserRouting = preset.upgrade === true || !!st.setupPreset;
  if (!keepUserRouting) {
    if (selectedProviders.size) { // nothing ticked = the user skipped the page: keep the defaults rather than SAVE everything
      for (const id of Object.keys(PROVIDER_CATALOG)) {
        if (!selectedProviders.has(id)) st.priorities[id] = "save";
        else if (st.priorities[id] === "save" || (!st.priorities[id] && PROVIDER_CATALOG[id].defaultPrio === "save"))
          st.priorities[id] = "normal";
      }
      const order = [...st.order, ...DEFAULT_ORDER.filter((id) => !st.order.includes(id))];
      st.order = [...order.filter((id) => selectedProviders.has(id)), ...order.filter((id) => !selectedProviders.has(id))];
    }
    st.setupPreset = { selectedClis: preset.selectedClis, localModels: preset.localModels, appliedAt, dismissed: false };
  } else if (!st.setupPreset) {
    // Upgrade from a version without setupPreset: record it as already seen so the "CLIs ready" bar stays hidden.
    st.setupPreset = { selectedClis: preset.selectedClis, localModels: preset.localModels, appliedAt, dismissed: true };
  }
  // v1.2.3: folders picked on the "Import Chats" page are remembered for every later Import scan, then auto-imported once.
  const chatImport = preset.chatImport && Object.values(preset.chatImport).some(Boolean) ? preset.chatImport : null;
  if (chatImport) {
    const dirs = migrateChatImportDirs(st.settings.chatImportDirs);
    for (const k of IMPORT_SOURCES) if (chatImport[k]) dirs[k] = chatImport[k];
    st.settings.chatImportDirs = dirs;
    st.setupPreset = { ...st.setupPreset, chatImport: { sources: IMPORT_SOURCES.filter((k) => chatImport[k]), imported: 0, skipped: 0, pending: true } };
  }
  const browserImport = preset.browserImport && preset.browserImport.browsers.length ? preset.browserImport : null;
  store.save();
  let markError = null;
  try {
    writeJsonAtomic(presetPath, { ...raw, version: raw.version ?? 1, applied: true, appliedAt });
  } catch (e) {
    markError = String(e?.message || e);
  }
  return { status: "applied", selectedClis: preset.selectedClis, localModels: preset.localModels, providers: keepUserRouting ? [] : [...selectedProviders], upgrade: keepUserRouting, chatImport, ...(browserImport ? { browserImport } : {}), markError };
}

// ==== State store — load, repair, change and save everything the app remembers ====
/** v2.0 Phase 1: storage backends. The v2.0 app server defaults to "sqlite"; HIVEMIND_STORAGE=json|sqlite overrides explicitly. */
export const STORAGE_MODES = Object.freeze(["json", "sqlite"]);
export function resolveStorageMode(opt, env = process.env, fallback = "json") {
  const envMode = typeof env?.HIVEMIND_STORAGE === "string" && env.HIVEMIND_STORAGE.trim() ? env.HIVEMIND_STORAGE.trim() : null;
  const v = opt ?? envMode ?? fallback;
  if (!STORAGE_MODES.includes(v)) throw new TypeError(`StateStore storage must be one of ${STORAGE_MODES.join(" / ")}`);
  return v;
}

/**
 * v2.4.3 (DAT-10) boot provenance gate, captured BEFORE defaults or auto-repairs run: attachment GC is allowed only
 * when this start loaded real, unrepaired data. An empty / missing database, a corrupt or missing state file, a
 * last-good fallback or any record repair disables attachment GC for this run (safe temp cleanup still works).
 */
export function bootProvenanceOf(loadedStatus, { storage = "json" } = {}) {
  if (loadedStatus === "ok") return { gcAllowed: true, reason: null, status: loadedStatus, storage };
  const reason = loadedStatus === "missing" ? (storage === "sqlite" ? "empty database" : "no state file") : loadedStatus === "corrupt" ? "corrupt state file" : `state ${loadedStatus}`;
  return { gcAllowed: false, reason, status: loadedStatus, storage };
}

export class StateStore {
  constructor(opts = {}) {
    if (opts != null && (typeof opts !== "object" || Array.isArray(opts))) {
      throw new TypeError("StateStore requires an options object: { dataDir, swarmStatePath, ... }");
    }
    const { dataDir = defaultDataDir(), swarmStatePath = defaultSwarmStatePath(), onChange, handoffDelayMs = HANDOFF_DELAY_MS, saveDebounceMs = 150 } = opts || {};
    this.dataDir = dataDir;
    // v1.2.8 Antigravity Catch-Up Handoff: thread ids whose <dataDir>/handoff/<id>.md is due for a deferred refresh
    this.handoffDelayMs = handoffDelayMs;
    this.handoffPending = new Set();
    this.handoffTimer = null;
    // v1.3.0: debounced disk flushes for high-frequency non-transition worker updates (immediate on status transitions & shutdown)
    this.saveDebounceMs = Number.isFinite(saveDebounceMs) && saveDebounceMs >= 0 ? saveDebounceMs : 150;
    this.saveTimer = null;
    // v2.4.2 (DAT-06): SQLite routine saves write only the rows that changed; dirtyFull = a whole-state write is due
    this.dirtyFull = false;
    this.dirtyMessages = new Map(); // `${threadId}\u0000${messageId}` -> { threadId, id }
    this.dirtyThreads = new Set();
    this.dirtyWorkers = new Set();
    this.dirtyKv = new Set();
    this.dirtyWorkerPrune = false;
    this.dbTableKeys = null;
    this.statePath = path.join(dataDir, "state.json");
    this.swarmStatePath = swarmStatePath;
    this.onChange = onChange || (() => {});
    const explicitOrEnvStorage = opts?.storage ?? (typeof process.env?.HIVEMIND_STORAGE === "string" && process.env.HIVEMIND_STORAGE.trim() ? process.env.HIVEMIND_STORAGE.trim() : null);
    const autoSqlite = !explicitOrEnvStorage && fs.existsSync(path.join(dataDir, DB_FILENAME));
    this.storage = resolveStorageMode(opts?.storage, process.env, autoSqlite ? "sqlite" : "json");
    this.db = null;
    this.hasFts5 = false;
    this.migration = null;
    let loaded;
    let restored = null; // v2.5.1: details of a last-good restore done now, or earlier and not acknowledged yet
    if (this.storage === "sqlite") {
      // v2.0 Phase 1: verified state.json -> hivemind.db migration (writes the v2 marker), then load from SQLite.
      this.migration = migrateStateJsonToSqlite(dataDir);
      restored = this.migration.recovery || null;
      const load = () => {
        const opened = openDatabase(this.migration.dbPath);
        this.db = opened.db;
        this.hasFts5 = opened.hasFts5;
        try {
          const fromDb = readFullState(this.db);
          return { data: Object.keys(fromDb).length ? fromDb : null, status: Object.keys(fromDb).length ? "ok" : "missing" };
        } catch (e) {
          try { this.db.close(); } catch { /* ignore */ }
          this.db = null;
          throw e;
        }
      };
      try { loaded = load(); } catch (e) {
        if (!isConfirmedDbCorruption(e)) throw e; // damage quick_check did not see, hit while reading every row
        restored = restoreFromLastGood(dataDir, e);
        loaded = load();
      }
      restored ||= pendingRecovery(dataDir);
    } else {
      // v1.3.35: downgrade guard — refuse to load/overwrite a stale state.json once v2.0 has migrated this data folder.
      if (fs.existsSync(path.join(dataDir, V2_MARKER_FILE))) {
        throw new Error(`Data folder already migrated to Hivemind Desktop v2.0 (${V2_MARKER_FILE}). Launch v2.0+ instead of v1.x.`);
      }
      loaded = loadJsonWithRecovery(this.statePath);
    }
    this.recovery = { status: loaded.status, backupPath: loaded.backupPath || null, staleWorkersReset: 0 };
    this.bootProvenance = bootProvenanceOf(loaded.status, { storage: this.storage }); // v2.4.3 DAT-10: before defaults / repairs
    if (restored) {
      const { restoredFromDate, quarantinedDb, restoredAt } = restored;
      Object.assign(this.recovery, { restoredFromLastGood: true, restoredFromDate, quarantinedDb, restoredAt });
      this.bootProvenance = { ...this.bootProvenance, gcAllowed: false, reason: "restored from last-good copy" };
    }
    // v1.3.35: a corrupt state.json (already copied to .corrupt.bak) falls back to the rolling last-good copy before
    // starting empty, so a damaged write never silently costs the user their chats.
    if (loaded.status === "corrupt") {
      const lastGood = loadJsonWithRecovery(`${this.statePath}${LAST_GOOD_SUFFIX}`);
      if (lastGood.status === "ok") {
        loaded.data = lastGood.data;
        this.recovery.restoredFromLastGood = true;
        this.bootProvenance = { ...this.bootProvenance, gcAllowed: false, reason: "restored from last-good copy" };
      }
    }
    // The order below matters: damaged records are repaired before the one-time cleanups read them, and one save at the end keeps it all.
    const saved = loaded.data;
    const base = freshState();
    // v1.2.26 audit R4: a non-object settings value ("abc" / [1, 2]) used to be spread in character by character
    const savedSettings = isPlainObject(saved?.settings) ? saved.settings : {};
    this.state = saved ? { ...base, ...saved, settings: { ...base.settings, ...savedSettings } } : base;
    for (const k of ["projects", "threads", "workers", "order"])
      if (!Array.isArray(this.state[k])) this.state[k] = base[k];
    for (const k of ["messages", "priorities"]) if (!isPlainObject(this.state[k])) this.state[k] = base[k];
    this.state.quotaPaused = normalizeQuotaPaused(this.state.quotaPaused, this.state.threads);
    // v2.3 WRK-12: a plan run that was auto-advancing before the restart loads paused (never spawns bees on boot)
    const planRunsBefore = JSON.stringify(this.state.planRuns ?? {});
    this.state.planRuns = normalizePlanRuns(this.state.planRuns, { projects: this.state.projects, threads: this.state.threads, boot: true });
    const planRunsChanged = Boolean(saved) && JSON.stringify(this.state.planRuns) !== planRunsBefore;
    // v2.4.2 (DAT-01): legacy thread.compactedArchive arrays move into the append-only compacted_archives table once
    let archivesMoved = false;
    if (this.db) {
      try { archivesMoved = this.state.threads.some((t) => Array.isArray(t?.compactedArchive)) && (migrateCompactedArchives(this.db, this.state), true); } catch { archivesMoved = false; /* kept on the thread; retried next open */ }
    }
    if (this.state.updateResume != null)
      this.state.updateResume = normalizeUpdateResume(this.state.updateResume, this.state.threads);
    if (this.state.updateResume == null) delete this.state.updateResume;
    // v1.2.26 audit R4: repair damaged records (hand-edited / truncated-then-merged files) instead of crashing on them
    const repaired = repairStateShape(this.state);
    this.recovery.repaired = repaired;
    if (repaired)
      this.bootProvenance = { ...this.bootProvenance, gcAllowed: false, reason: "records were auto-repaired at startup" };
    if (repaired && saved) {
      this.repairBackupPath = this.cleanupBackupPath("repair");
      try { this.writeCleanupBackup(this.repairBackupPath); } catch { /* best effort */ }
    }
    // v2.6.0: a damaged studio block falls back per field; projects that never used Studio get no new key
    for (const p of this.state.projects) if (p && p.studio !== undefined) p.studio = normalizeProjectStudio(p.studio);
    stripRemovedProviders(this.state);
    // v1.2.6: older threads have no directModel (= Queen Bee); a damaged value falls back to Queen Bee too.
    for (const t of this.state.threads) {
      if (!t || typeof t !== "object") continue;
      try { t.directModel = normalizeDirectModel(t.directModel); } catch { t.directModel = null; }
    }
    this.state.settings.voice = migrateVoice(this.state.settings.voice);
    // v2.6.0 one-time: a profile that still holds the old default seats gets the new ones; a different list was the user's choice
    if (saved && typeof savedSettings?.councilSeatsUserEdited !== "boolean") {
      const seats = this.state.settings.council?.seats;
      const untouched = !Array.isArray(seats) || !seats.length || [LEGACY_COUNCIL_SEATS, DEFAULT_COUNCIL.seats.join()].includes(seats.join());
      if (untouched)
        this.state.settings.council = { ...(this.state.settings.council || {}), seats: [...DEFAULT_COUNCIL.seats] };
      this.state.settings.councilSeatsUserEdited = !untouched;
    }
    try {
      Object.assign(this.state.settings, normalizeUiSettings({ style: this.state.settings.style, palette: this.state.settings.palette, voice: this.state.settings.voice || {}, council: this.state.settings.council || {} }));
    } catch {
      Object.assign(this.state.settings, { style: base.settings.style, palette: base.settings.palette, voice: base.settings.voice, council: base.settings.council });
    }
    try {
      this.state.settings.safety = normalizeSafety(this.state.settings.safety || {});
    } catch {
      this.state.settings.safety = { ...DEFAULT_SAFETY };
    }
    this.state.settings.browserApprovals = normalizeBrowserApprovals(this.state.settings.browserApprovals); // v2.4.4
    try {
      this.state.settings.localModel = normalizeLocalModel(this.state.settings.localModel ?? "");
    } catch {
      this.state.settings.localModel = "";
    }
    this.state.settings.appearance = migrateAppearance(this.state.settings.appearance);
    Object.assign(this.state.settings, migrateBackgrounds(this.state.settings)); // v1.2.30
    // v1.3.x one-time: legacy Bees panel bg -> Right Sidebar zone, Chat panel bg -> Main Chat zone (image copied, never deleted)
    let bgZonesMoved = false;
    try {
      const z = migrateZoneBackgrounds(this.state.settings, { copyImage: (from, to) => copyPanelImage(this.dataDir, from, to) });
      this.state.settings.zoneBackgrounds = z.zoneBackgrounds;
      this.state.settings.bgZonesMigrated = true;
      this.bgZoneMigration = z.moved;
      bgZonesMoved = z.moved.length > 0;
    } catch { /* keep the zones as loaded; retried on the next start */ }
    this.state.settings.layout = migrateLayout(this.state.settings.layout);
    this.state.settings.extensions = normalizeExtensions(this.state.settings.extensions);
    try {
      this.state.settings.context = normalizeContextSettings(this.state.settings.context || {});
    } catch {
      this.state.settings.context = { ...DEFAULT_CONTEXT_SETTINGS };
    }
    // v1.2.31: an existing saved list is offered newer default rows (e.g. Alt+Shift+G Fix grammar) once
    if (Array.isArray(saved?.settings?.keybinds)) {
      const kb = addLaterDefaults(migrateKeybinds(saved.settings.keybinds), saved.settings.keybindDefaultsSeen);
      this.state.settings.keybinds = kb.rows;
      this.state.settings.keybindDefaultsSeen = kb.seen;
    } else {
      this.state.settings.keybinds = migrateKeybinds(saved?.settings?.keybinds);
      this.state.settings.keybindDefaultsSeen = [...LATER_DEFAULT_IDS];
    }
    if (typeof this.state.settings.smartRouting !== "boolean") this.state.settings.smartRouting = true;
    if (typeof this.state.settings.promptSuggestions !== "boolean") this.state.settings.promptSuggestions = true;
    this.state.settings.mutedSignInClis = normalizeMutedSignInClis(this.state.settings.mutedSignInClis); // v1.2.22
    this.state.settings.modelPins = normalizeModelPins(this.state.settings.modelPins); // v1.2.28
    if (typeof this.state.settings.autoRefreshModels !== "boolean")
      this.state.settings.autoRefreshModels = true; // v2.5.0
    if (typeof this.state.settings.autoReconcileLocal !== "boolean")
      this.state.settings.autoReconcileLocal = true; // v2.5.0
    this.state.settings.planLabels = normalizePlanLabels(this.state.settings.planLabels); // v1.2.29 (corruption-safe)
    this.state.settings.workTimers = migrateWorkTimers(this.state.settings.workTimers); // v1.2.29 (corruption-safe) + v2.2.2 neutral Stop default
    this.state.settings.quickLaunch = normalizeQuickLaunch(this.state.settings.quickLaunch); // v1.2.34 (corruption-safe)
    if (typeof this.state.settings.autoDelegateReads !== "boolean")
      this.state.settings.autoDelegateReads = true; // v1.2.30
    for (const k of ["smartModelTiering", "specialtyRouting"])
      if (typeof this.state.settings[k] !== "boolean") this.state.settings[k] = true; // v2.8.0
    if (typeof this.state.settings.fastCoordinatorEnabled !== "boolean")
      this.state.settings.fastCoordinatorEnabled = true; // v1.2.32
    // v2.5.4: preserve a v2.5.3 custom-wizard non-Claude Queen (which stored fable: "save" + chosen Queen first in order)
    // when upgrading from a state file that predates settings.taskModels.queen.
    const savedTaskModels = saved?.settings?.taskModels;
    if (savedTaskModels && typeof savedTaskModels === "object" && !Object.hasOwn(savedTaskModels, "queen")
      && saved?.settings?.onboarding?.mode === "custom" && saved?.priorities?.fable === "save") {
      const reviewIds = new Set(["codex", "gclaude", "gemini", "claude"]);
      const firstCustom = (Array.isArray(saved.order) ? saved.order : []).find((id) => reviewIds.has(id) && saved.priorities?.[id] !== "save");
      if (firstCustom && firstCustom !== "claude") {
        this.state.settings.taskModels = { ...savedTaskModels, queen: { providerId: firstCustom, model: "", effort: "high" } };
      }
    }
    this.state.settings.taskModels = normalizeTaskModels(this.state.settings.taskModels); // v1.2.30 / v2.5.4 (corruption-safe)
    if (typeof this.state.settings.spellAutoCorrect !== "boolean") this.state.settings.spellAutoCorrect = true;
    if (typeof this.state.settings.spellCheck !== "boolean") this.state.settings.spellCheck = true; // v1.3.26
    this.state.settings.spellDictionary = normalizeSpellDictionary(this.state.settings.spellDictionary);
    this.state.settings.spellLearned = normalizeSpellLearned(this.state.settings.spellLearned); // corruption-safe
    // v2.8.4 (SET-07) one-time: a saved "side_panel" for images was only the old default written out, so it moves to the
    // full-window viewer once. Decided on the RAW saved value; the marker is stamped on every start (fresh installs too), so a
    // Side Panel the user picks later stays. Kept inside settings: works in SQLite and JSON storage, never counts as a repair.
    let linkClickMoved = false;
    if (savedSettings.linkClickLightboxV284 !== true) {
      if (saved && savedSettings.linkClick?.image === "side_panel") this.state.settings.linkClick = { ...savedSettings.linkClick, image: "lightbox" };
      linkClickMoved = Boolean(saved);
    }
    this.state.settings.linkClickLightboxV284 = true;
    this.state.settings.linkClick = normalizeLinkClick(null, this.state.settings.linkClick); // v2.3 (corruption-safe, every type present)
    this.state.settings.localImage = normalizeLocalImageSettings(null, this.state.settings.localImage); // v2.8.4 (corruption-safe)
    // v1.2.19: a thread's stored next-prompt suggestion is a short single line or null
    for (const t of this.state.threads || [])
      if (t && "nextSuggestion" in t) t.nextSuggestion = cleanSuggestion(t.nextSuggestion);
    try {
      this.state.settings.capabilityDefaults = normalizeCapabilityDefaults(this.state.settings.capabilityDefaults);
    } catch {
      this.state.settings.capabilityDefaults = {};
    }
    for (const [k, v] of Object.entries(DEFAULT_WINDOW_SETTINGS))
      if (typeof this.state.settings[k] !== "boolean") this.state.settings[k] = v;
    if (typeof this.state.settings.tourCompleted !== "boolean") this.state.settings.tourCompleted = false;
    this.state.settings.aiHeadMode = normalizeAiHeadMode(this.state.settings.aiHeadMode); // v2.0.0 Phase 5B
    this.state.settings.aiHeadPalette = normalizeAiHeadPalette(this.state.settings.aiHeadPalette);
    this.state.settings.aiHeadMaterial = normalizeAiHeadMaterial(this.state.settings.aiHeadMaterial);
    this.state.settings.aiHeadPrimaryColor = normalizeAiHeadColor(this.state.settings.aiHeadPrimaryColor); // v2.0.0 Phase 5C
    this.state.settings.aiHeadSecondaryColor = normalizeAiHeadColor(this.state.settings.aiHeadSecondaryColor);
    this.state.settings.aiHeadDotColor = normalizeAiHeadColor(this.state.settings.aiHeadDotColor);
    this.state.settings.aiHeadGlowColor = normalizeAiHeadColor(this.state.settings.aiHeadGlowColor);
    this.state.settings.aiHeadGlowIntensity = normalizeAiHeadGlowIntensity(this.state.settings.aiHeadGlowIntensity);
    this.state.settings.aiHeadBreathingWave = normalizeAiHeadBreathingWave(this.state.settings.aiHeadBreathingWave);
    // v1.3.18: fresh install -> the First-Time Setup opens; an upgrade with saved settings / threads is never ambushed
    this.state.settings.onboarding = migrateOnboarding(saved);
    this.state.settings.chatImportDirs = migrateChatImportDirs(this.state.settings.chatImportDirs);
    const setupPreset = normalizeSetupPreset(this.state.setupPreset);
    if (setupPreset) this.state.setupPreset = setupPreset; else delete this.state.setupPreset;
    // Latest requested protocol that may not have reached disk yet (e.g. state file locked). Wins over everything.
    this.protocolOverride = null;
    // v1.2.30: ISO-string worker timestamps (hand-merged / imported history) become epoch ms; numeric records are untouched
    const timesFixed = normalizeWorkerTimes(this.state.workers);
    this.recovery.workerTimesNormalized = timesFixed;
    // Any worker still marked "working" belongs to a process that died with the previous app session.
    const stale = this.resetStaleWorkers();
    // v1.2.15: old worker records get a readable name (the raw id is never shown as a name)
    for (const w of this.state.workers)
      if (w && typeof w === "object" && w.role !== "queen" && w.role !== "direct" && !cleanBeeName(w.name))
        w.name = legacyBeeName(w);
    // v1.2.3 importCleanupV2: one-time cleanup of the old chat import (state.json backed up first; fresh installs skip it).
    this.importMigration = null;
    let migrated = false;
    this.importMigrationV3 = null;
    if (!saved) this.state.importSchema = IMPORT_SCHEMA;
    else {
      if (!(Number(saved.importSchema) >= IMPORT_SCHEMA_V2)) {
        const needsWork = this.state.threads.some((t) => t?.importedKey) || this.state.projects.length > 0;
        let backedUp = !needsWork;
        if (needsWork) {
          this.importBackupPath = this.cleanupBackupPath("import-v2");
          try {
            this.writeCleanupBackup(this.importBackupPath);
            backedUp = true;
          } catch {
            backedUp = false;
          }
        }
        if (backedUp) {
          this.importMigration = migrateImportCleanupV2(this.state);
          migrated = true;
        }
      }
      // v1.2.7 importCleanupV3: refresh untouched Claude Code / Codex imports for the rich display (backup first, once).
      if (Number(this.state.importSchema) === IMPORT_SCHEMA_V2) {
        const needsWork = this.state.threads.some((t) => t?.importedKey);
        let backedUp = !needsWork;
        if (needsWork) {
          this.importBackupV3Path = this.cleanupBackupPath("import-v3");
          try {
            this.writeCleanupBackup(this.importBackupV3Path);
            backedUp = true;
          } catch {
            backedUp = false;
          }
        }
        if (backedUp) {
          this.importMigrationV3 = migrateImportCleanupV3(this.state);
          migrated = true;
        }
      }
    }
    // v1.2.15 importQueenCleanV4: strip Queen Bee internals Live Folder Sync leaked into threads (backup first, once).
    this.queenCleanV4 = null;
    if (saved && !this.state.queenCleanV4) {
      const leaks = countQueenLeaks(this.state);
      let backedUp = leaks === 0;
      if (leaks > 0) {
        this.queenCleanV4BackupPath = this.cleanupBackupPath("queen-clean-v4");
        try {
          this.writeCleanupBackup(this.queenCleanV4BackupPath);
          backedUp = true;
        } catch {
          backedUp = false;
        }
      }
      if (backedUp) {
        this.queenCleanV4 = migrateQueenCleanV4(this.state);
        if (leaks > 0) migrated = true;
      }
    }
    // v2.1.4 full-context migration: reset stale pre-v1.3.31 CLI sessions on existing / restored-backup threads
    // so every old chat automatically re-packs full thread history instead of resuming a 12-message truncated session.
    this.contextMigrationV2 = null;
    if (!saved) {
      this.state.contextSchema = FULL_CONTEXT_SCHEMA;
    } else {
      const legacyCtx = countLegacyContextThreads(this.state);
      const needsContextMigration = !(Number(saved.contextSchema) >= FULL_CONTEXT_SCHEMA) || legacyCtx.unstamped > 0;
      if (needsContextMigration) {
        let backedUp = legacyCtx.staleSessions === 0;
        if (legacyCtx.staleSessions > 0) {
          const stamp = Date.now();
          const srcPath = this.storage === "sqlite" ? path.join(this.dataDir, DB_FILENAME) : this.statePath;
          const bakPath = `${srcPath}.context-v2-${stamp}.bak`;
          this.contextMigrationV2BackupPath = bakPath;
          try {
            if (this.storage === "sqlite" && this.db) {
              const escaped = bakPath.replace(/'/g, "''");
              this.db.exec(`VACUUM INTO '${escaped}'`);
              const { db: checkDb } = openDatabase(bakPath, { readOnly: true });
              try { dbQuickCheck(checkDb); } finally { checkDb.close(); }
              backedUp = true;
              void enforceBackupRetention(this.dataDir); // DAT-09 writer-side cap (honours the initial cleanup gate)
            } else if (fs.existsSync(srcPath)) {
              fs.copyFileSync(srcPath, bakPath);
              backedUp = true;
            }
          } catch {
            try { if (fs.existsSync(bakPath)) fs.unlinkSync(bakPath); } catch { /* ignore */ }
            backedUp = false;
          }
        }
        if (backedUp) {
          this.contextMigrationV2 = migrateFullContextV2(this.state);
          if (legacyCtx.staleSessions > 0 || legacyCtx.unstamped > 0 || Number(saved.contextSchema) !== FULL_CONTEXT_SCHEMA)
            migrated = true;
        }
      }
    }
    if (stale || timesFixed || migrated || repaired || bgZonesMoved || linkClickMoved || planRunsChanged || archivesMoved || loaded.status === "corrupt") { try { this.save(); } catch { /* reported on the next save */ } }
    this.syncShellSettings();
  }

  // ==== Small settings — safety, timers, context, approvals ====
  /** v2.5.1: one-time backup name for a startup cleanup, next to the file that really holds the data in this mode. */
  cleanupBackupPath(tag) {
    return `${this.storage === "sqlite" ? path.join(this.dataDir, DB_FILENAME) : this.statePath}.${tag}.bak`;
  }

  /**
   * Write that backup unless it exists. SQLite: a consistent VACUUM INTO snapshot of the live database (a plain file copy
   * would miss rows still in the WAL), checked and then renamed into place. Throws on failure, leaving nothing partial.
   */
  writeCleanupBackup(dest) {
    if (fs.existsSync(dest)) return;
    if (this.storage !== "sqlite") {
      fs.copyFileSync(this.statePath, dest);
      return;
    }
    const tmp = `${dest}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      this.db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const { db: checkDb } = openDatabase(tmp, { readOnly: true });
      try { dbQuickCheck(checkDb); } finally { checkDb.close(); }
      renameWithRetry(tmp, dest);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }

  /**
   * v2.5.1: mirror the window settings into shell-settings.json after a successful load / save. Written only when a value
   * changed or the file is gone. Best effort: a locked file never fails a save, and the next save tries again.
   */
  syncShellSettings() {
    const key = JSON.stringify(shellSettingsOf(this.state.settings));
    if (key === this.shellSettingsKey && fs.existsSync(path.join(this.dataDir, SHELL_SETTINGS_FILE))) return;
    try {
      writeShellSettingsAtomic(this.dataDir, this.state.settings);
      this.shellSettingsKey = key;
    } catch {
      this.shellSettingsKey = null;
    }
  }

  /** Mark workers left "working" by a previous session as stopped. Returns how many were reset. */
  resetStaleWorkers(reason = "Interrupted by shutdown") {
    let n = 0;
    const now = Date.now();
    for (const w of this.state.workers) {
      if (w && STALE_WORKER_STATUSES.includes(w.status)) {
        w.status = "stopped";
        w.error = reason;
        w.endedAt = w.endedAt || now;
        w.updatedAt = now;
        n++;
      }
    }
    // v1.2.34: a step checklist cut off by the shutdown stops spinning
    for (const list of Object.values(this.state.messages || {}))
      for (const m of Array.isArray(list) ? list : [])
        if (m?.meta?.stepChecklist?.live) m.meta.stepChecklist = settleChecklist(m.meta.stepChecklist);
    this.recovery.staleWorkersReset += n;
    return n;
  }

  getSafety() { return { ...this.state.settings.safety }; }

  /** v1.2.29: Start Work / Stop Work timers (a normalized copy). */
  getWorkTimers() { return normalizeWorkTimers(this.state.settings.workTimers); }

  /**
   * v1.2.29: replace the work timers and persist. rollback: true (API edits) restores the previous timers when the save
   * fails; the timer engine passes false so a fired timer is never re-armed in memory by a locked state file.
   */
  setWorkTimers(next, { rollback = false } = {}) {
    const prev = this.state.settings.workTimers;
    this.state.settings.workTimers = normalizeWorkTimers(next);
    try {
      this.saveRows({ kv: ["settings"] });
    } catch (e) {
      if (rollback) this.state.settings.workTimers = prev;
      throw e;
    } // DAT-06: one kv row
    return this.getWorkTimers();
  }

  getContextSettings() { return { ...DEFAULT_CONTEXT_SETTINGS, ...(this.state.settings.context || {}) }; }

  /** v1.2.2: validate + persist settings.context (rolled back when the save fails). */
  setContextSettings(patch = {}) {
    const next = normalizeContextSettings(patch, this.getContextSettings());
    const prev = this.state.settings.context;
    this.state.settings.context = next;
    try {
      this.saveRows({ kv: ["settings"] });
    } catch (e) {
      this.state.settings.context = prev;
      throw e;
    }
    this.emit("settings", { context: next });
    return { ...next };
  }

  /** v1.2.3: custom chat-import folders ({ claude, codex, antigravity }, "" = default folder only). */
  getChatImportDirs() { return migrateChatImportDirs(this.state.settings.chatImportDirs); }

  /** v1.2.3: record the result of the installer's one-time chat auto-import in setupPreset.chatImport. */
  recordPresetChatImport(r = {}) {
    if (!this.state.setupPreset) return null;
    const prev = this.state.setupPreset.chatImport || { sources: [], imported: 0, skipped: 0 };
    this.state.setupPreset = { ...this.state.setupPreset, chatImport: normalizePresetChatImport({ ...prev, imported: r.imported, skipped: r.skipped, pending: false }) };
    this.save();
    this.emit("settings", { setupPreset: this.state.setupPreset });
    return this.state.setupPreset.chatImport;
  }

  /** Hide the first-launch "CLIs ready / sign in" bar for good. Returns the stored setupPreset (or null). */
  dismissSetupPreset() {
    if (!this.state.setupPreset) return null;
    this.state.setupPreset = { ...this.state.setupPreset, dismissed: true };
    this.save();
    this.emit("settings", { setupPreset: this.state.setupPreset });
    return this.state.setupPreset;
  }

  /** v2.4.4 (BRW-04): remembered agent browser approvals (a normalized copy). */
  getBrowserApprovals() { return normalizeBrowserApprovals(this.state.settings.browserApprovals); }

  /** v2.4.4 (BRW-04): replace the remembered approvals; DAT-06 one kv row, rolled back when the save fails. */
  setBrowserApprovals(next) {
    const prev = this.state.settings.browserApprovals;
    this.state.settings.browserApprovals = normalizeBrowserApprovals(next);
    try {
      this.saveRows({ kv: ["settings"] });
    } catch (e) {
      this.state.settings.browserApprovals = prev;
      throw e;
    }
    this.emit("settings", { browserApprovals: this.getBrowserApprovals() });
    return this.getBrowserApprovals();
  }

  setSafety(patch = {}) {
    this.state.settings.safety = normalizeSafety(patch, this.state.settings.safety);
    this.saveRows({ kv: ["settings"] });
    this.emit("safety", this.state.settings.safety);
    return this.getSafety();
  }

  // ==== Saving — remember what changed, write just that, retry what failed (DAT-06) ====
  /** Something (a whole-state write or changed rows) is still waiting to reach disk. Setting it marks a full write due. */
  get saveDirty() {
    return this.dirtyFull || this.dirtyMessages.size > 0 || this.dirtyThreads.size > 0 || this.dirtyWorkers.size > 0 || this.dirtyKv.size > 0 || this.dirtyWorkerPrune;
  }

  set saveDirty(v) { this.dirtyFull = Boolean(v); }

  clearDirtyRows() {
    this.dirtyMessages.clear();
    this.dirtyThreads.clear();
    this.dirtyWorkers.clear();
    this.dirtyKv.clear();
    this.dirtyWorkerPrune = false;
  }

  /**
   * Whole-state write (state.json, or writeFullState() in SQLite mode). Used for bulk / structural changes; routine
   * SQLite saves go through saveRows() instead. A failure keeps dirtyFull set so the next save / flush() retries it.
   * `beforeCommit(db)` (SQLite only) runs inside the same transaction, so its changes commit or roll back with the state.
   */
  save({ beforeCommit = null } = {}) {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.dirtyFull = false;
    this.clearDirtyRows(); // a whole-state write covers every pending row
    const diskState = { ...this.state, workers: (this.state.workers || []).map(compactWorkerForDisk) };
    try {
      if (this.storage === "sqlite") {
        if (!this.db) throw new Error("state store is closed");
        const db = this.db;
        // writeFullState() owns its transaction, so extra work joins it right before its COMMIT
        const target = beforeCommit ? { prepare: (sql) => db.prepare(sql), exec: (sql) => {
          if (sql === "COMMIT") beforeCommit(db);
          return db.exec(sql);
        } } : db;
        writeFullState(target, JSON.parse(JSON.stringify(diskState)));
        this.dbTableKeys = null;
      } else writeStateJsonAtomic(this.statePath, diskState);
    } catch (e) {
      this.dirtyFull = true; // v1.3.35: a failed write stays pending, so the next save / flush() on shutdown retries it
      throw e;
    }
    this.syncShellSettings();
  }

  /** v2.4.2 (DAT-06): remember which rows changed: { messages: [[threadId, messageId]], threads, workers, kv, pruneWorkers }. */
  markRows({ messages = [], threads = [], workers = [], kv = [], pruneWorkers = false } = {}) {
    for (const [threadId, id] of messages) this.dirtyMessages.set(`${threadId}\u0000${id}`, { threadId, id });
    for (const id of threads) this.dirtyThreads.add(id);
    for (const id of workers) this.dirtyWorkers.add(id);
    for (const k of kv) this.dirtyKv.add(k);
    if (pruneWorkers) this.dirtyWorkerPrune = true;
  }

  /** v2.4.2 (DAT-06): persist just these rows now (SQLite), or the whole state (JSON mode). Throws on failure. */
  saveRows(spec) {
    if (this.storage !== "sqlite") {
      this.save();
      return;
    }
    this.markRows(spec);
    this.persistDirty();
  }

  /** v2.4.2 (DAT-06): debounced saveRows() for high-frequency updates (streaming worker ticks). */
  scheduleRows(spec) {
    if (this.storage !== "sqlite") { this.scheduleSave(); return; }
    this.markRows(spec);
    if (this.saveDebounceMs <= 0) {
      this.persistDirty();
      return;
    }
    this.armSaveTimer();
  }

  /**
   * Write every pending changed row in ONE small transaction (O(changed rows), never a deep clone of the whole state).
   * Falls back to the whole-state save() when one is already due or the database has no table layout yet.
   */
  persistDirty() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirtyFull || this.storage !== "sqlite") {
      this.save();
      return;
    }
    if (!this.saveDirty) return;
    if (!this.db) throw new Error("state store is closed");
    if (!this.dbTableKeys) this.dbTableKeys = tableBackedKeys(this.db);
    const need = [...(this.dirtyMessages.size ? ["messages"] : []), ...(this.dirtyThreads.size || this.dirtyMessages.size ? ["threads"] : []), ...(this.dirtyWorkers.size || this.dirtyWorkerPrune ? ["workers"] : [])];
    const tableShapedNow = (k) => (k === "messages" ? isPlainObject(this.state.messages) : Array.isArray(this.state[k]));
    const layoutOk = need.every((k) => this.dbTableKeys.has(k) && tableShapedNow(k)) && ![...this.dirtyKv].some((k) => ["projects", "threads", "workers", "messages"].includes(k));
    if (!layoutOk) {
      this.save();
      return;
    }
    const messages = [];
    for (const { threadId, id } of this.dirtyMessages.values()) {
      const list = this.state.messages[threadId];
      if (!Array.isArray(list)) continue;
      const seq = list[list.length - 1]?.id === id ? list.length - 1 : list.findIndex((m) => m?.id === id);
      if (seq >= 0) messages.push({ threadId, seq, msg: list[seq] });
    }
    const threads = [...this.dirtyThreads].map((id) => this.getThread(id)).filter(Boolean);
    const workers = [...this.dirtyWorkers].map((id) => this.getWorker(id)).filter(Boolean).map(compactWorkerForDisk);
    const keepWorkerIds = this.dirtyWorkerPrune ? this.state.workers.map((w) => w?.id) : null;
    const kv = [...this.dirtyKv].map((k) => [k, this.state[k]]);
    const pending = { messages: new Map(this.dirtyMessages), threads: new Set(this.dirtyThreads), workers: new Set(this.dirtyWorkers), kv: new Set(this.dirtyKv), prune: this.dirtyWorkerPrune };
    this.clearDirtyRows();
    let ok;
    try {
      ok = writeRowsIncremental(this.db, { messages, threads, workers, keepWorkerIds, kv });
    } catch (e) {
      // kept pending: the next save / flush() retries exactly these rows
      for (const [k, v] of pending.messages) this.dirtyMessages.set(k, v);
      for (const x of pending.threads) this.dirtyThreads.add(x);
      for (const x of pending.workers) this.dirtyWorkers.add(x);
      for (const x of pending.kv) this.dirtyKv.add(x);
      if (pending.prune) this.dirtyWorkerPrune = true;
      throw e;
    }
    if (!ok) this.save(); // a thread row was missing (layout drift): fall back to one whole-state write
    else if (pending.kv.has("settings")) this.syncShellSettings();
  }

  armSaveTimer() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (!this.saveDirty) return;
      try { this.flush(); } catch { /* v1.3.35: kept dirty; retried by the next save / flush() */ }
    }, this.saveDebounceMs);
    this.saveTimer.unref?.();
  }

  /** Coalesce rapid non-transition disk writes into one whole-state flush (JSON mode). */
  scheduleSave() {
    this.dirtyFull = true;
    if (this.saveDebounceMs <= 0) {
      this.save();
      return;
    }
    this.armSaveTimer();
  }

  /**
   * Flush every pending write synchronously (DAT-02 shutdown / close / tests): a due whole-state write, or else every
   * pending changed row in one transaction. Nothing waiting is ever dropped.
   */
  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirtyFull) this.save();
    else if (this.saveDirty) this.persistDirty();
  }

  /** v2.0 Phase 1: flush, then (sqlite mode) checkpoint the WAL and close the database. Safe to call twice. */
  close() {
    let err = null;
    try { this.flush(); } catch (e) { err = e; }
    if (this.db) {
      try { dbCheckpoint(this.db, "PASSIVE"); } catch { /* best effort */ }
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
    if (err) throw err;
  }

  // ==== Usage, Studio rows and work that waits for a restart or a quota reset ====
  /** v2.0 Phase 1: append one usage / cost event to the ledger (no-op in json mode; never throws). */
  recordUsage(ev) {
    if (this.storage !== "sqlite" || !this.db || !ev) return null;
    try { return recordUsageEvent(this.db, ev); } catch { return null; }
  }

  /**
   * v2.6.0: ledger entry for a run whose answer never becomes a chat message (Department Leads, council seats, climb and
   * Ever-Buzz workers). addMessage() records its own usage, so a run must use one or the other, never both.
   */
  recordDetachedUsage({ projectId = null, threadId = null, workerId = null, provider = null, model = null, taskType = "studio", durationMs = 0, usage = null, at = Date.now() } = {}) {
    const u = normalizeUsage(usage);
    return u ? this.recordUsage({ at, projectId, threadId, workerId, provider, model, taskType, durationMs, ...u }) : null;
  }

  /** v2.6.0: the Studio rows of this database (null in JSON mode: Studio needs SQLite). */
  get studioStore() {
    if (this.storage !== "sqlite" || !this.db) return null;
    if (this.studioDb !== this.db) {
      this.studioDb = this.db;
      this.studioRows = createStudioStore(this.db, { dataDir: this.dataDir });
    }
    return this.studioRows;
  }

  /** v2.9.0: the production contract tables of this database (null in JSON mode: no contract, every project is a legacy one). */
  get methodStore() {
    if (this.storage !== "sqlite" || !this.db) return null;
    if (this.methodDb !== this.db) {
      this.methodDb = this.db;
      this.methodRows = createMethodStore(this.db);
    }
    return this.methodRows;
  }

  /**
   * v2.6.0 boot hook (server start only): everything Studio / Honey Climb / Ever-Buzz had running is parked until the
   * user resumes it. A restart never starts a bee by itself. Returns the counts (null in JSON mode).
   */
  pauseActiveJobsOnBoot() {
    const s = this.studioStore;
    if (!s) return null;
    const counts = s.pauseActiveJobsOnBoot();
    for (const p of this.state.projects) {
      for (const j of s.listJobs(p.id)) if (["planning", "reviewing"].includes(j.status)) { s.updateJob(j.id, { status: PAUSED_ON_RESTART, reason: "Hivemind was restarted. Click Resume to continue." }); counts.jobs += 1; }
    }
    return counts;
  }

  /** v2.6.0: server/index.mjs hands in (projectId) -> the slim contract summary (no memory text). */
  setStudioSummaryProvider(fn) { this.studioSummaryOf = typeof fn === "function" ? fn : null; }

  /** { [projectId]: summary } for projects that have a studio block; {} when Studio was never used. */
  studioSummaries() {
    const out = {};
    if (!this.studioSummaryOf) return out;
    for (const p of this.state.projects) {
      if (!p?.studio) continue;
      try { const s = this.studioSummaryOf(p.id); if (s) out[p.id] = s; } catch { /* one damaged project never blocks /api/state */ }
    }
    return out;
  }

  /** v1.3.0: read / persist quota-paused auto-resume entries across restarts. */
  getQuotaPaused() {
    return normalizeQuotaPaused(this.state.quotaPaused, this.state.threads);
  }

  setQuotaPaused(entries) {
    const next = normalizeQuotaPaused(entries, this.state.threads);
    const prev = this.state.quotaPaused;
    if (JSON.stringify(next) === JSON.stringify(prev || {})) return next;
    this.state.quotaPaused = next;
    try {
      this.saveRows({ kv: ["quotaPaused"] });
    } catch (e) {
      this.state.quotaPaused = prev;
      throw e;
    }
    return next;
  }

  /**
   * v2.1.4 pause-for-update: persist the auto-resume payload (SQLite and JSON both go through save()). Throws when the
   * write fails, so the update gate never restarts without it.
   */
  setUpdateResume(payload) {
    const next = normalizeUpdateResume(payload, this.state.threads);
    const prev = this.state.updateResume;
    if (next) this.state.updateResume = next; else delete this.state.updateResume;
    try {
      this.save();
    } catch (e) {
      if (prev) this.state.updateResume = prev; else delete this.state.updateResume;
      throw e;
    }
    return next;
  }

  /** v2.1.4: the saved auto-resume payload (a copy), or null. Read-only. */
  peekUpdateResume() {
    const p = normalizeUpdateResume(this.state.updateResume, this.state.threads);
    return p ? JSON.parse(JSON.stringify(p)) : null;
  }

  /**
   * v2.1.4: ONE-SHOT read of the auto-resume payload. It is removed from disk first and returned only when that removal
   * was saved: a payload that cannot be cleared is never replayed, so a locked disk can never loop it on every restart.
   * A payload older than UPDATE_RESUME_MAX_AGE_MS is dropped. Returns { payload, error?, expired? }.
   */
  takeUpdateResume({ now = Date.now() } = {}) {
    if (this.state.updateResume == null) return { payload: null };
    const raw = this.state.updateResume;
    const p = normalizeUpdateResume(raw, this.state.threads);
    delete this.state.updateResume;
    try {
      this.save();
    } catch (e) {
      this.state.updateResume = raw;
      return { payload: null, error: String(e?.message || e) };
    }
    if (!p) return { payload: null };
    if (now - p.at > UPDATE_RESUME_MAX_AGE_MS) return { payload: null, expired: true };
    return { payload: p };
  }

  emit(type, data) {
    // v2.6.0: the UI never hears about a hidden department thread (its panel reloads on studio_update instead)
    if (type === "thread" && data?.kind === "dept") return;
    if ((type === "message" || type === "message_meta") && data?.threadId && this.getThread(data.threadId)?.kind === "dept")
      return;
    try { this.onChange(type, data); } catch { /* listener error */ }
  }

  // ==== Shared state with Antigravity — only while its sync is on ====

  get syncOn() { return Boolean(this.state.settings.syncAntigravity); }

  setSyncAntigravity(enabled) {
    this.state.settings.syncAntigravity = Boolean(enabled);
    if (this.syncOn) {
      // Adopt the shared protocol when turning sync on.
      const shared = readJsonSafe(this.swarmStatePath);
      if (shared && PROTOCOLS.includes(shared.protocol)) this.state.protocol = shared.protocol;
    }
    this.save();
    this.emit("settings", { syncAntigravity: this.syncOn });
    return this.syncOn;
  }

  /** Merge a patch into the shared swarm state file, preserving every other key (retry read + atomic rename). */
  writeSwarmState(patch, renameOpts = {}) {
    const cur = readJsonWithRetry(this.swarmStatePath, renameOpts) || {};
    writeJsonAtomic(this.swarmStatePath, { ...cur, ...patch, updatedAt: Date.now() }, renameOpts);
  }

  readSwarmState() { return readJsonSafe(this.swarmStatePath); }

  // ==== Protocol and seat order ====

  getProtocol() {
    if (this.protocolOverride) return this.protocolOverride;
    if (this.syncOn) {
      const shared = readJsonSafe(this.swarmStatePath);
      if (shared && PROTOCOLS.includes(shared.protocol)) return shared.protocol;
    }
    return this.state.protocol;
  }

  // ---- Plan runs of Start Work (WRK-12) ----

  /** The plan-run record of a project (or null). */
  getPlanRun(projectId) { return (projectId && this.state.planRuns?.[projectId]) || null; }

  /** The plan-run record driving a thread (or null). */
  planRunForThread(threadId) {
    if (!threadId) return null;
    return Object.values(this.state.planRuns || {}).find((r) => r?.threadId === threadId) || null;
  }

  /** Every plan-run record (GET /api/state). */
  listPlanRuns() { return Object.values(this.state.planRuns || {}); }

  /** Create / replace (or, with null, clear) a project's plan run. Persisted; rolled back when the save fails. */
  setPlanRun(projectId, next) {
    if (!projectId) return null;
    const prev = this.state.planRuns || {};
    const map = { ...prev };
    const run = next == null ? null : normalizePlanRun({ ...next, updatedAt: Date.now() }, projectId);
    if (run) map[projectId] = run; else delete map[projectId];
    this.state.planRuns = map;
    try {
      this.saveRows({ kv: ["planRuns"] });
    } catch (e) {
      this.state.planRuns = prev;
      throw e;
    }
    this.emit("plan_run", { projectId, planRun: run });
    return run;
  }

  /** In memory only: Wind Down parks armed plan runs (resumable by Start); End Now clears them completely. */
  applyProtocolToPlanRuns(protocol) {
    const runs = this.state.planRuns || {};
    let changed = false;
    for (const [pid, r] of Object.entries(runs)) {
      if (!r) continue;
      if (protocol === "end_now" && (r.active || PLAN_RUN_ARMED.includes(r.status) || r.status === "paused")) {
        delete runs[pid];
        changed = true;
        this.emit("plan_run", { projectId: pid, planRun: null });
      } else if (protocol === "wind_down" && r.active && PLAN_RUN_ARMED.includes(r.status)) {
        runs[pid] = { ...r, status: "paused", reason: "Wind Down - click Start to continue", updatedAt: Date.now() };
        changed = true;
        this.emit("plan_run", { projectId: pid, planRun: runs[pid] });
      }
    }
    return changed;
  }

  /**
   * Switch the protocol in memory only (no disk I/O, cannot fail on a locked file). getProtocol() returns it until a
   * later setProtocol() persists successfully. Used by END NOW so workers are stopped before anything is saved.
   */
  latchProtocol(protocol) {
    if (!PROTOCOLS.includes(protocol)) throw new Error(`unknown protocol '${protocol}' (use ${PROTOCOLS.join(", ")})`);
    this.rememberRunProtocol();
    this.protocolOverride = protocol;
    this.state.protocol = protocol;
    this.state.protocolUpdatedAt = Date.now();
    this.applyProtocolToPlanRuns(protocol);
    this.emit("protocol", { protocol });
    return protocol;
  }

  /**
   * v1.2.31: remember the protocol that was running (Normal / Full Tilt) before a switch, so a chat "start" out of
   * END NOW / WIND DOWN returns to it (in memory only; after a restart it falls back to Normal).
   */
  rememberRunProtocol() {
    const cur = this.protocolOverride || this.state.protocol;
    if (cur === "normal" || cur === "full_tilt") this.lastRunProtocol = cur;
  }

  /** v1.2.31: the last running protocol (Normal / Full Tilt), or null when none is known this session. */
  getLastRunProtocol() {
    const cur = this.getProtocol();
    if (cur === "normal" || cur === "full_tilt") return cur;
    return this.lastRunProtocol || null;
  }

  setProtocol(protocol, reason = "") {
    if (!PROTOCOLS.includes(protocol)) throw new Error(`unknown protocol '${protocol}' (use ${PROTOCOLS.join(", ")})`);
    this.rememberRunProtocol();
    const now = Date.now();
    this.protocolOverride = protocol; // in effect immediately, even if a save below throws
    this.state.protocol = protocol;
    this.state.protocolUpdatedAt = now;
    this.applyProtocolToPlanRuns(protocol); // v2.3 WRK-12: persisted by the save below
    this.save();
    if (this.syncOn)
      this.writeSwarmState({ protocol, protocolUpdatedAt: now, protocolReason: reason || "set from Hivemind Desktop" });
    this.protocolOverride = null; // persisted: the normal (local / shared file) source is authoritative again
    this.emit("protocol", { protocol });
    return protocol;
  }

  /** v2.10.0 (ACT-01): a seat this app really has: the built-in table, the saved order, a local endpoint or the last scan. */
  isKnownProvider(id) {
    if (typeof id !== "string" || !id) return false;
    return Object.hasOwn(PROVIDER_CATALOG, id) || EXTRA_CLI_IDS.includes(id) || this.state.order.includes(id)
      || (this.state.settings.localEndpoints || []).some((e) => e?.id === id) || Boolean(this.scannedProviderIds?.().includes(id));
  }

  setPriority({ order, id, prio } = {}) {
    // everything is checked before anything changes
    const unknown = [...(Array.isArray(order) ? order : []), ...(id !== undefined ? [id] : [])].find((x) => !this.isKnownProvider(x));
    if (unknown !== undefined) throw Object.assign(new Error(`unknown provider '${String(unknown).slice(0, 64)}'`), { status: 400 });
    if (id !== undefined && !PRIOS.includes(prio)) throw new Error(`unknown priority '${prio}' (use ${PRIOS.join(", ")})`);
    if (Array.isArray(order)) {
      const clean = [];
      for (const x of order) if (typeof x === "string" && !clean.includes(x)) clean.push(x);
      for (const x of this.state.order) if (!clean.includes(x)) clean.push(x);
      this.state.order = clean;
    }
    if (id !== undefined) this.state.priorities[id] = prio;
    this.save();
    this.emit("priority", { order: this.state.order, priorities: this.state.priorities });
    return { order: this.state.order, priorities: this.state.priorities };
  }

  /** v1.3.18 First-Time Setup: replace the whole routing order + priorities in one save (validated ids / prios). */
  applyRouting({ order, priorities } = {}) {
    if (!Array.isArray(order) || !order.every((x) => typeof x === "string" && /^[\w:.-]{1,64}$/.test(x)))
      throw new Error("order must be a list of provider ids");
    if (!priorities || typeof priorities !== "object" || Array.isArray(priorities))
      throw new Error("priorities must be an object");
    for (const [id, prio] of Object.entries(priorities))
      if (!PRIOS.includes(prio) || !/^[\w:.-]{1,64}$/.test(id))
        throw new Error(`unknown priority '${prio}' (use ${PRIOS.join(", ")})`);
    const clean = [...new Set(order)];
    for (const x of this.state.order) if (!clean.includes(x)) clean.push(x);
    this.state.order = clean;
    this.state.priorities = { ...this.state.priorities, ...priorities };
    this.save();
    this.emit("priority", { order: this.state.order, priorities: this.state.priorities });
    return { order: this.state.order, priorities: this.state.priorities };
  }

  // ==== Settings changes — every value is checked before it is kept ====
  updateSettings(patch = {}) {
    const allowed = ["localEndpoints", "cliOverrides", "enabled"];
    // validate before any change
    const safety = "safety" in patch ? normalizeSafety(patch.safety, this.state.settings.safety) : null;
    const localModel = "localModel" in patch ? normalizeLocalModel(patch.localModel) : null;
    const ui = normalizeUiSettings(patch, this.state.settings);
    // v1.2.18 Wave 4: smartRouting (boolean) + capabilityDefaults (full replace; { capability: null } entries reset)
    if ("smartRouting" in patch) {
      if (typeof patch.smartRouting !== "boolean") throw new Error("smartRouting must be true or false");
      ui.smartRouting = patch.smartRouting;
    }
    if ("capabilityDefaults" in patch) ui.capabilityDefaults = normalizeCapabilityDefaults(patch.capabilityDefaults);
    // v1.2.26 audit: capabilityDefaultsPatch merges onto the CURRENT server-side defaults ({ capability: null } resets one),
    // so a Settings window opened from a stale snapshot can never erase a "Remember my choice" saved a moment earlier.
    if ("capabilityDefaultsPatch" in patch) {
      const d = patch.capabilityDefaultsPatch;
      if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error("capabilityDefaultsPatch must be an object of { capability: optionId | null }");
      normalizeCapabilityDefaults(d); // validates every key / value (null entries allowed)
      const merged = { ...(ui.capabilityDefaults || this.state.settings.capabilityDefaults || {}) };
      for (const [k, v] of Object.entries(d)) { if (v === null || v === "") delete merged[k]; else merged[k] = v; }
      ui.capabilityDefaults = normalizeCapabilityDefaults(merged);
    }
    // v1.2.19: Tab-to-accept next-prompt suggestions on / off
    if ("promptSuggestions" in patch) {
      if (typeof patch.promptSuggestions !== "boolean") throw new Error("promptSuggestions must be true or false");
      ui.promptSuggestions = patch.promptSuggestions;
    }
    // v1.2.22: muted "Sign in needed" reminders (full replace; [] unmutes all)
    if ("mutedSignInClis" in patch)
      ui.mutedSignInClis = normalizeMutedSignInClis(patch.mutedSignInClis, { strict: true });
    // v1.2.28: per-seat Default model pins (full replace; {} = every seat follows the latest flagship)
    if ("modelPins" in patch) ui.modelPins = normalizeModelPins(patch.modelPins, { strict: true });
    // v2.5.0: CLI & Model Updates toggles (booleans only)
    for (const k of ["autoRefreshModels", "autoReconcileLocal"]) if (k in patch) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be true or false`);
      ui[k] = patch[k];
    }
    // v1.2.29: per-seat Plan label overrides (full replace; {} = every seat shows its detected / default plan)
    if ("planLabels" in patch) ui.planLabels = normalizePlanLabels(patch.planLabels, { strict: true });
    // v1.2.30: Queen Bee quota protection toggle + per-task routing slots (merged per slot; { scout: null } resets it)
    if ("autoDelegateReads" in patch) {
      if (typeof patch.autoDelegateReads !== "boolean") throw new Error("autoDelegateReads must be true or false");
      ui.autoDelegateReads = patch.autoDelegateReads;
    }
    for (const k of ["smartModelTiering", "specialtyRouting"]) if (k in patch) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be true or false`);
      ui[k] = patch[k];
    } // v2.8.0
    if ("fastCoordinatorEnabled" in patch) {
      if (typeof patch.fastCoordinatorEnabled !== "boolean")
        throw new Error("fastCoordinatorEnabled must be true or false");
      ui.fastCoordinatorEnabled = patch.fastCoordinatorEnabled;
    }
    if ("taskModels" in patch)
      ui.taskModels = normalizeTaskModels(patch.taskModels, { strict: true, base: this.state.settings.taskModels });
    // Offline spelling auto-correct toggle + personal dictionary (full replace or server-side add/remove merge)
    if ("spellAutoCorrect" in patch) {
      if (typeof patch.spellAutoCorrect !== "boolean") throw new Error("spellAutoCorrect must be true or false");
      ui.spellAutoCorrect = patch.spellAutoCorrect;
    }
    if ("spellCheck" in patch) { if (typeof patch.spellCheck !== "boolean") throw new Error("spellCheck must be true or false"); ui.spellCheck = patch.spellCheck; }
    if ("spellDictionary" in patch)
      ui.spellDictionary = normalizeSpellDictionary(patch.spellDictionary, { strict: true });
    if ("spellDictionaryAdd" in patch) {
      const w = normalizeSpellWord(patch.spellDictionaryAdd);
      if (!w) throw new Error("spellDictionaryAdd must be a valid word");
      const cur = ui.spellDictionary || this.state.settings.spellDictionary || [];
      ui.spellDictionary = normalizeSpellDictionary([...cur, w], { strict: true });
    }
    if ("spellDictionaryRemove" in patch) {
      const w = normalizeSpellWord(patch.spellDictionaryRemove);
      if (!w) throw new Error("spellDictionaryRemove must be a valid word");
      const cur = ui.spellDictionary || this.state.settings.spellDictionary || [];
      ui.spellDictionary = cur.filter((x) => x !== w);
    }
    // Learned auto-corrections: full replace ({} clears), set/update one pair, or remove one typo (server-side merge)
    if ("spellLearned" in patch) ui.spellLearned = normalizeSpellLearned(patch.spellLearned, { strict: true });
    if ("spellLearnedSet" in patch) {
      const p = patch.spellLearnedSet;
      const typo = normalizeSpellWord(p?.typo);
      const fix = normalizeSpellWord(p?.correction);
      if (!typo || !fix || typo === fix)
        throw new Error("spellLearnedSet needs a typo and a different correction word");
      const cur = { ...(ui.spellLearned || this.state.settings.spellLearned || {}) };
      delete cur[typo];
      cur[typo] = fix;
      ui.spellLearned = normalizeSpellLearned(cur, { strict: true });
    }
    if ("spellLearnedRemove" in patch) {
      const typo = normalizeSpellWord(patch.spellLearnedRemove);
      if (!typo) throw new Error("spellLearnedRemove must be a valid word");
      const cur = { ...(ui.spellLearned || this.state.settings.spellLearned || {}) };
      delete cur[typo];
      ui.spellLearned = cur;
    }
    // v2.3 Chat Links: per-file-type left-click action (merged per type; null resets one type; unknown types / actions rejected)
    if ("linkClick" in patch)
      ui.linkClick = normalizeLinkClick(patch.linkClick, this.state.settings.linkClick, { strict: true });
    if ("localImage" in patch)
      ui.localImage = normalizeLocalImageSettings(patch.localImage, this.state.settings.localImage, { strict: true }); // v2.8.4
    // v1.2.30 backgrounds: global mode, folder slideshow (folder must exist); v1.3.x whole-zone overrides (null = follow global)
    if ("bgMode" in patch) ui.bgMode = normalizeBgMode(patch.bgMode);
    if ("bgSlideshow" in patch) ui.bgSlideshow = normalizeSlideshow(patch.bgSlideshow, this.state.settings.bgSlideshow);
    if ("panelBackgrounds" in patch) throw Object.assign(new Error("per-panel backgrounds were replaced by zone backgrounds: use zoneBackgrounds (left_sidebar, right_sidebar, main_chat)"), { status: 400 });
    if ("zoneBackgrounds" in patch)
      ui.zoneBackgrounds = normalizeZoneBackgrounds(patch.zoneBackgrounds, this.state.settings.zoneBackgrounds);
    // v1.2.30 Chat -> Project -> Global: per-project / per-chat overrides (merged per id; null = follow the next level)
    if ("projectBackgrounds" in patch)
      ui.projectBackgrounds = normalizeScopedBackgrounds(patch.projectBackgrounds, this.state.settings.projectBackgrounds, { label: "projectBackgrounds" });
    if ("threadBackgrounds" in patch)
      ui.threadBackgrounds = normalizeScopedBackgrounds(patch.threadBackgrounds, this.state.settings.threadBackgrounds, { label: "threadBackgrounds" });
    if (ui.bgMode === "slideshow" && !(ui.bgSlideshow || this.state.settings.bgSlideshow)?.folder)
      throw new Error("pick a slideshow folder first");
    if ("cliOverrides" in patch) {
      const o = patch.cliOverrides;
      if (!o || typeof o !== "object" || Array.isArray(o) || !Object.entries(o).every(([k, v]) => /^[a-z_]{1,32}$/.test(k) && typeof v === "string" && v.length < 1024))
        throw new Error("cliOverrides must map cli names to path strings");
      for (const [k, v] of Object.entries(o)) {
        const trimmed = v.trim();
        if (!trimmed) {
          delete o[k];
          continue;
        }
        if (/[\0\r\n"%^&|<>!;\x60$]/.test(trimmed))
          throw new Error(`cliOverrides.${k} contains unsafe shell metacharacters`);
        o[k] = trimmed;
      }
    }
    Object.assign(this.state.settings, ui);
    for (const k of allowed) if (k in patch) this.state.settings[k] = patch[k];
    if (safety) this.state.settings.safety = safety;
    if (localModel != null) this.state.settings.localModel = localModel;
    this.save();
    this.emit("settings", this.state.settings);
    return this.state.settings;
  }

  // ---- v1.2.34 Quick Launch bar (settings.quickLaunch). Storing a shortcut never opens it.
  getQuickLaunch() { return this.state.settings.quickLaunch; }
  #setQuickLaunch(next) {
    this.state.settings.quickLaunch = next;
    this.save();
    this.emit("settings", this.state.settings);
    this.emit("quick_launch", { dock: next.dock, autoHide: next.autoHide, count: next.items.length });
    return next;
  }
  updateQuickLaunch(patch) { return this.#setQuickLaunch(patchQuickLaunch(this.getQuickLaunch(), patch)); }
  /** Add, or update the matching shortcut in place. { item, updated, skipped }. */
  addQuickLaunch(raw, opts) {
    const r = upsertItem(this.getQuickLaunch(), raw, opts);
    if (!r.skipped) this.#setQuickLaunch(r.state);
    return { item: r.item, updated: r.updated, skipped: r.skipped };
  }
  removeQuickLaunch(id) { return this.#setQuickLaunch(removeItem(this.getQuickLaunch(), id)); }
  /** The user confirmed this exact program once (suggested by Queen Bee). */
  approveQuickLaunch(id) {
    const cur = this.getQuickLaunch();
    return this.#setQuickLaunch({ ...cur, items: cur.items.map((x) => (x.id === id ? { ...x, approved: true } : x)) });
  }

  /** v1.2.5 opt-in GitHub Releases update check settings ({ check, repo }). */
  getUpdateSettings() {
    try {
      return normalizeUpdateSettings({}, this.state.settings.updates || DEFAULT_UPDATE_SETTINGS);
    } catch {
      return { ...DEFAULT_UPDATE_SETTINGS };
    }
  }

  setUpdateSettings(patch = {}, opts = {}) {
    const next = normalizeUpdateSettings(patch, this.getUpdateSettings(), opts);
    const prev = this.state.settings.updates;
    this.state.settings.updates = next;
    try {
      this.save();
    } catch (e) {
      this.state.settings.updates = prev;
      throw e;
    }
    this.emit("settings", this.state.settings);
    return next;
  }

  /**
   * v1.3.x: a zone's (or, with scope "project" / "thread", a project's / chat's) uploaded image
   * ({ imagePath, imageVersion }) -> mode "image"; null clears it (back to the next level). Returns that scope's map.
   */
  setPanelBackgroundImage(panelId, meta, scope = "zone") {
    if (!["zone", "project", "thread"].includes(scope))
      throw Object.assign(new Error("scope must be zone, project or thread"), { status: 400 });
    const key = scope === "project" ? "projectBackgrounds" : scope === "thread" ? "threadBackgrounds" : "zoneBackgrounds";
    const id = scope === "zone" ? bgZoneId(panelId) : (bgImageKey(scope, panelId) ? String(panelId) : null);
    if (!id) throw Object.assign(new Error(`unknown ${scope}`), { status: 400 });
    if (scope === "project" && !this.getProject(id)) throw Object.assign(new Error("unknown project"), { status: 404 });
    if (scope === "thread" && !this.getThread(id)) throw Object.assign(new Error("unknown thread"), { status: 404 });
    const all = { ...(this.state.settings[key] || {}) };
    const cur = all[id] || {};
    if (meta) all[id] = { ...cur, mode: "image", imagePath: meta.imagePath, imageVersion: meta.imageVersion };
    else if (cur.mode === "image") delete all[id];
    else if (all[id]) {
      all[id] = { ...cur };
      delete all[id].imagePath;
      delete all[id].imageVersion;
    }
    this.state.settings[key] = all;
    this.save();
    this.emit("settings", this.state.settings);
    return all;
  }

  /** Custom background image meta ({ ext, version } or null), set only by the upload / clear endpoint. */
  setBackgroundImage(meta) {
    this.state.settings.appearance = { ...migrateAppearance(this.state.settings.appearance), bgImage: meta ? { ext: meta.ext, version: meta.version } : null };
    if (meta && this.state.settings.appearance.surface !== "image") this.state.settings.appearance.surface = "image";
    if (!meta && this.state.settings.appearance.surface === "image") this.state.settings.appearance.surface = "solid";
    this.save();
    this.emit("settings", this.state.settings);
    return this.state.settings.appearance;
  }

  // ==== Projects and chats ====

  normalizeExtraFolders(raw, mainPath = "") {
    if (!Array.isArray(raw)) throw new Error("extraFolders must be an array of folder paths");
    if (raw.length > 10) throw new Error("at most 10 extra folders per project");
    const mainNorm = mainPath ? path.resolve(mainPath).toLowerCase() : "";
    const out = [];
    const seen = new Set();
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim() || /[\r\n]/.test(item))
        throw new Error("each extra folder must be a single-line folder path");
      const trimmed = item.trim();
      if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) throw new Error(`extra folder not found: ${trimmed}`);
      const abs = path.resolve(trimmed);
      const why = sensitiveFolderReason(abs, { dataDir: this.dataDir, extra: true });
      if (why) throw Object.assign(new Error(`extra folder not allowed (${why}): ${abs}`), { status: 400 });
      const key = abs.toLowerCase();
      if (key === mainNorm || seen.has(key)) continue;
      seen.add(key);
      out.push(abs);
    }
    return out;
  }

  /**
   * v1.2.26 audit: a project's plan file must be an existing regular *.md file INSIDE the project folder or one of its
   * extra folders. Before this, any existing file (state.json, a credential file, a system file) could be set as
   * plannedPath and then overwritten wholesale through POST /api/planned/save.
   */
  normalizePlannedPath(raw, roots = []) {
    if (typeof raw !== "string" || !raw.trim() || /[\r\n\0]/.test(raw))
      throw Object.assign(new Error("plannedPath must be null or an existing .md file path"), { status: 400 });
    const abs = path.resolve(raw.trim());
    let st = null;
    try { st = fs.statSync(abs); } catch { st = null; }
    if (!st || !st.isFile())
      throw Object.assign(new Error("plannedPath must be null or an existing .md file path"), { status: 400 });
    if (!/\.(?:md|markdown)$/i.test(abs)) throw Object.assign(new Error("plannedPath must be a Markdown (.md) file"), { status: 400 });
    if (unsafePathShape(raw.trim(), { allowUnc: true }) || unsafePathShape(abs, { allowUnc: true }))
      throw Object.assign(new Error("plannedPath must be a plain local .md file path"), { status: 400 });
    if (!roots.some((r) => r && folderInside(abs, r) && folderKey(abs) !== folderKey(r)))
      throw Object.assign(new Error("plannedPath must be inside the project folder or one of its extra folders"), { status: 400 });
    // v1.2.26 audit R3: the REAL .md (junctions / symlinks resolved) must stay inside the REAL path of a root too
    const realMd = realFolderPath(abs);
    if (!realMd || !roots.some((r) => {
      const rr = r && realFolderPath(r);
      return rr && folderInside(realMd, rr) && folderKey(realMd) !== folderKey(rr);
    }))
      throw Object.assign(new Error("plannedPath must be inside the project folder or one of its extra folders"), { status: 400 });
    if (sensitiveFolderReason(path.dirname(abs), { dataDir: this.dataDir, extra: true }))
      throw Object.assign(new Error("plannedPath is in a protected folder"), { status: 400 });
    return abs;
  }

  addProject({ name, path: p, plannedPath, extraFolders } = {}, { save = true } = {}) {
    if (!name || typeof name !== "string") throw new Error("project name required");
    if (!p || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error("project path must be an existing folder");
    const abs = path.resolve(p);
    const existing = this.state.projects.find((x) => x.path.toLowerCase() === abs.toLowerCase());
    if (existing) return existing;
    const why = sensitiveFolderReason(abs, { dataDir: this.dataDir });
    if (why) throw Object.assign(new Error(`project folder not allowed (${why}): ${abs}`), { status: 400 });
    const extras = extraFolders !== undefined ? this.normalizeExtraFolders(extraFolders, abs) : [];
    const checkedPlanned = plannedPath === undefined || plannedPath === null || plannedPath === "" ? null : this.normalizePlannedPath(plannedPath, [abs, ...extras]);
    const findPlanned = () => {
      if (checkedPlanned) return checkedPlanned;
      if (fs.existsSync(path.join(abs, "planned.md"))) return path.join(abs, "planned.md");
      for (const f of extras) if (fs.existsSync(path.join(f, "planned.md"))) return path.join(f, "planned.md");
      return null;
    };
    const proj = { id: newId("proj"), name: name.slice(0, 120), path: abs, plannedPath: findPlanned(), ...(extras.length ? { extraFolders: extras } : {}), createdAt: Date.now() };
    this.state.projects.push(proj);
    if (!this.state.activeProjectId) this.state.activeProjectId = proj.id;
    if (save) this.save(); // v1.2.3: batch auto-import passes { save: false } and saves once at the end
    this.emit("project", proj);
    return proj;
  }

  getProject(id) { return this.state.projects.find((p) => p.id === id) || null; }

  setActiveProject(id) {
    if (!this.getProject(id)) throw new Error("unknown project");
    this.state.activeProjectId = id;
    this.save();
    this.emit("project", { activeProjectId: id });
    return id;
  }

  /** Shared Antigravity protocol (null when sync is off or the file is missing / invalid). */
  sharedProtocol() {
    if (!this.syncOn) return null;
    const s = readJsonSafe(this.swarmStatePath);
    return s && PROTOCOLS.includes(s.protocol) ? s.protocol : null;
  }

  /** kind "dept" + deptId (v2.6.0): a Department Lead's hidden thread, see isUserVisibleThread(). */
  addThread({ projectId, title, kind = null, deptId = null } = {}) {
    if (projectId && !this.getProject(projectId)) throw new Error("unknown project");
    const t = { id: newId("thr"), permissionMode: null, directModel: null, projectId: projectId || null, title: String(title || "New chat").slice(0, 200), createdAt: Date.now(), updatedAt: Date.now(), contextSchema: FULL_CONTEXT_SCHEMA, ...(kind === "dept" ? { kind, deptId: deptId ? String(deptId) : null } : {}) };
    this.state.threads.push(t);
    this.state.messages[t.id] = [];
    this.save();
    this.emit("thread", t);
    return t;
  }

  updateThread(id, patch) {
    const thread = this.getThread(id);
    if (!thread) throw new Error("unknown thread");
    const previous = { ...thread };
    Object.assign(thread, patch);
    try { this.saveRows({ threads: [id] }); } catch (error) {
      for (const key of Object.keys(patch)) delete thread[key];
      Object.assign(thread, previous);
      throw error;
    }
    this.emit("thread", thread);
    return thread;
  }

  setPermission(id, mode) {
    if (mode !== "inherit" && !PERMISSION_MODES.includes(mode)) throw new Error("invalid permission mode");
    return this.updateThread(id, { permissionMode: mode === "inherit" ? null : mode });
  }

  getThread(id) { return this.state.threads.find((t) => t.id === id) || null; }

  /**
   * v1.2.19: the thread's Tab-to-accept next-prompt suggestion (a validated single line of at most 120 chars, or null).
   * Saved in state.json; a new user message clears it. Returns the stored value.
   */
  setThreadSuggestion(threadId, text) {
    const t = this.getThread(threadId);
    if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
    const next = text == null ? null : cleanSuggestion(String(text));
    if ((t.nextSuggestion ?? null) === next) return next;
    const prev = t.nextSuggestion;
    t.nextSuggestion = next;
    try {
      this.saveRows({ threads: [threadId] });
    } catch (e) {
      t.nextSuggestion = prev;
      throw e;
    }
    this.emit("thread", t);
    return next;
  }

  // ==== Chat and project menus — rename, pin, move, fork, delete ====

  /** Validated thread patch: { title?, pinned?, unread?, archived?, projectId? (null = no project) }. */
  patchThread(id, body = {}) {
    if (!this.getThread(id)) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("patch must be an object");
    const patch = {};
    if ("title" in body) {
      if (typeof body.title !== "string" || !body.title.trim() || /[\r\n]/.test(body.title))
        throw new Error("title must be a non-empty single line");
      patch.title = body.title.trim().slice(0, 200);
      patch.titleCustomized = true; // v1.2.8: a user rename is never overwritten by Live Folder Sync / Re-scan
    }
    for (const k of ["pinned", "unread", "archived"]) {
      if (!(k in body)) continue;
      if (typeof body[k] !== "boolean") throw new Error(`${k} must be true or false`);
      patch[k] = body[k];
    }
    if ("projectId" in body) {
      if (body.projectId !== null && (typeof body.projectId !== "string" || !this.getProject(body.projectId)))
        throw new Error("unknown project");
      patch.projectId = body.projectId;
    }
    // v1.2.6: pin a Direct model on this thread (null = back to 👑 Queen Bee / Hive mode)
    if ("directModel" in body) patch.directModel = normalizeDirectModel(body.directModel);
    if (!Object.keys(patch).length)
      throw new Error("nothing to update (title, pinned, unread, archived, projectId or directModel)");
    return this.updateThread(id, patch);
  }

  /**
   * Fork a thread into a new one with copies of its messages (all of them, or 0..upToMessageIndex inclusive).
   * Imported-session links (importedKey / resumeSessionId) and pending plans are never copied.
   */
  forkThread(id, { upToMessageIndex } = {}) {
    const src = this.getThread(id);
    if (!src) throw Object.assign(new Error("unknown thread"), { status: 404 });
    const all = this.getMessages(id);
    let upTo = all.length - 1;
    if (upToMessageIndex !== undefined && upToMessageIndex !== null) {
      if (!Number.isInteger(upToMessageIndex) || upToMessageIndex < 0 || upToMessageIndex >= all.length)
        throw new Error(`upToMessageIndex must be an integer from 0 to ${Math.max(0, all.length - 1)}`);
      upTo = upToMessageIndex;
    }
    const now = Date.now();
    const t = {
      id: newId("thr"), permissionMode: src.permissionMode ?? null, projectId: src.projectId || null,
      title: `${String(src.title || "Chat").slice(0, 190)} (fork)`, createdAt: now, updatedAt: now, forkedFrom: src.id, directModel: src.directModel || null, contextSchema: FULL_CONTEXT_SCHEMA,
      ...(src.importedFrom ? { importedFrom: src.importedFrom } : {}),
    };
    const list = all.slice(0, upTo + 1).map((m) => ({ ...m, id: newId("msg"), threadId: t.id, meta: m.meta && typeof m.meta === "object" ? structuredClone(m.meta) : {} }));
    for (const m of list) {
      if (m.meta.stepChecklist)
        m.meta.stepChecklist = settleChecklist(m.meta.stepChecklist); // v1.2.34: the running bees belong to the original
      if (m.meta.appAction) m.meta.appAction = settleAppAction(m.meta.appAction); // v2.10.0 (ACT-03): a click belongs to the original card
    }
    this.state.threads.push(t);
    this.state.messages[t.id] = list;
    try { this.save(); } catch (e) {
      this.state.threads = this.state.threads.filter((x) => x.id !== t.id);
      delete this.state.messages[t.id];
      throw e;
    }
    this.emit("thread", t);
    return { ...t, messageCount: list.length };
  }

  /**
   * v1.2.30 auto-fork on reply: copy an imported CLI thread (title + full history) into a brand-new NATIVE Hivemind
   * thread (no importedFrom / importedKey / resumeSessionId / syncFrozen; copiedFrom = src.id; projectId and the
   * recorded importedCwd kept as-is, so no project is ever created). The imported original is left untouched and keeps live-syncing as a read-only mirror.
   */
  forkImportedToNative(id) {
    const src = this.getThread(id);
    if (!src) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (!src.importedFrom) throw Object.assign(new Error("not an imported thread"), { status: 400 });
    const now = Date.now();
    const thread = {
      id: newId("thr"), permissionMode: src.permissionMode ?? null, directModel: src.directModel || null, projectId: src.projectId || null,
      title: String(src.title || "Chat").slice(0, 200), createdAt: now, updatedAt: now, copiedFrom: src.id,
      // the recorded workspace folder (not an import link): an unassigned fork still runs where the chat happened,
      // never in an unrelated active project (orchestrator.projectFor)
      ...(typeof src.importedCwd === "string" && src.importedCwd ? { importedCwd: src.importedCwd } : {}),
    };
    const list = this.getMessages(id).map((m) => ({ ...m, id: newId("msg"), threadId: thread.id, meta: m.meta && typeof m.meta === "object" ? structuredClone(m.meta) : {} }));
    this.state.threads.push(thread);
    this.state.messages[thread.id] = list;
    try { this.save(); } catch (e) {
      this.state.threads = this.state.threads.filter((x) => x.id !== thread.id);
      delete this.state.messages[thread.id];
      throw e;
    }
    this.emit("thread", thread);
    return { ...thread, messageCount: list.length };
  }

  /**
   * v1.2.18 1-click folder-to-project: put a thread into the project for `folderPath` (reusing a project whose folder
   * matches case-insensitively, otherwise creating one named after the folder). A native Hivemind thread is MOVED
   * (projectId set, never duplicated); an imported CLI thread is COPIED into a new native thread of that project
   * (title + full history, no import links) and the original stays untouched for Live Folder Sync.
   * Returns { project, thread, copied, createdProject } and makes the project active.
   */
  assignThreadToProject(id, { path: folderPath } = {}) {
    const src = this.getThread(id);
    if (!src) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (typeof folderPath !== "string" || !folderPath.trim())
      throw Object.assign(new Error("path must be a folder path"), { status: 400 });
    const dir = folderPath.trim();
    let isDir = false;
    try { isDir = fs.statSync(dir).isDirectory(); } catch { isDir = false; }
    if (!isDir) throw Object.assign(new Error("path must be an existing folder"), { status: 400 });
    const abs = path.resolve(dir);
    const before = { projects: [...this.state.projects], active: this.state.activeProjectId };
    let project = this.state.projects.find((x) => String(x.path).toLowerCase() === abs.toLowerCase()) || null;
    const createdProject = !project;
    if (!project) project = this.addProject({ name: path.basename(abs) || abs, path: abs }, { save: false });
    let thread;
    let copied = false;
    if (!src.importedFrom) {
      const prevProject = src.projectId;
      src.projectId = project.id;
      src.updatedAt = Date.now();
      this.state.activeProjectId = project.id;
      try {
        this.save();
      } catch (e) {
        src.projectId = prevProject;
        this.state.projects = before.projects;
        this.state.activeProjectId = before.active;
        throw e;
      }
      thread = src;
    } else {
      const now = Date.now();
      thread = {
        id: newId("thr"), permissionMode: src.permissionMode ?? null, directModel: src.directModel || null, projectId: project.id,
        title: String(src.title || "Chat").slice(0, 200), createdAt: now, updatedAt: now, copiedFrom: src.id,
      };
      const list = this.getMessages(id).map((m) => ({ ...m, id: newId("msg"), threadId: thread.id, meta: m.meta && typeof m.meta === "object" ? structuredClone(m.meta) : {} }));
      this.state.threads.push(thread);
      this.state.messages[thread.id] = list;
      this.state.activeProjectId = project.id;
      try { this.save(); } catch (e) {
        this.state.threads = this.state.threads.filter((x) => x.id !== thread.id);
        delete this.state.messages[thread.id];
        this.state.projects = before.projects;
        this.state.activeProjectId = before.active;
        throw e;
      }
      copied = true;
    }
    this.emit("thread", thread);
    this.emit("project", { activeProjectId: project.id });
    return { project, thread, copied, createdProject };
  }

  /** Delete a thread, its messages and (v2.5.1) its archived pre-compaction transcripts, all in one transaction. */
  deleteThread(id) {
    const t = this.getThread(id);
    if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
    // Kept so everything can be put back: when the save fails, the chat must look as if nothing had happened.
    const msgs = this.state.messages[id];
    const qp = this.state.quotaPaused?.[id];
    const bgs = this.state.settings.threadBackgrounds;
    const bg = bgs?.[id]; // v1.2.30: its chat background goes too
    this.state.threads = this.state.threads.filter((x) => x.id !== id);
    delete this.state.messages[id];
    if (qp !== undefined && this.state.quotaPaused) delete this.state.quotaPaused[id];
    if (bg) {
      this.state.settings.threadBackgrounds = { ...bgs };
      delete this.state.settings.threadBackgrounds[id];
    }
    try { this.save({ beforeCommit: (db) => db.prepare("DELETE FROM compacted_archives WHERE thread_id = ?").run(String(id)) }); } catch (e) {
      this.state.threads.push(t);
      if (msgs) this.state.messages[id] = msgs;
      if (qp !== undefined && this.state.quotaPaused) this.state.quotaPaused[id] = qp;
      if (bg) this.state.settings.threadBackgrounds = bgs;
      throw e;
    }
    try { removeHandoff(this.dataDir, t); } catch { /* best-effort: never blocks the delete */ }
    if (bg) { try { clearPanelImage(this.dataDir, bgImageKey("thread", id)); } catch { /* best-effort */ } }
    this.emit("thread", { id, deleted: true });
    return { ok: true, id };
  }

  /** Validated project patch: { name?, pinned?, extraFolders?, plannedPath?, studio? (v2.6.0, merged) }. */
  updateProject(id, body = {}) {
    const p = this.getProject(id);
    if (!p) throw Object.assign(new Error("unknown project"), { status: 404 });
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("patch must be an object");
    const patch = {};
    if ("name" in body) {
      if (typeof body.name !== "string" || !body.name.trim() || /[\r\n]/.test(body.name))
        throw new Error("name must be a non-empty single line");
      patch.name = body.name.trim().slice(0, 120);
    }
    if ("pinned" in body) {
      if (typeof body.pinned !== "boolean") throw new Error("pinned must be true or false");
      patch.pinned = body.pinned;
    }
    if ("extraFolders" in body) {
      patch.extraFolders = this.normalizeExtraFolders(body.extraFolders, p.path);
      if (!("plannedPath" in body) && !p.plannedPath) {
        for (const f of patch.extraFolders) if (fs.existsSync(path.join(f, "planned.md"))) {
          patch.plannedPath = path.join(f, "planned.md");
          break;
        }
      }
    }
    if ("plannedPath" in body) {
      if (body.plannedPath === null || body.plannedPath === "") patch.plannedPath = null;
      else patch.plannedPath = this.normalizePlannedPath(body.plannedPath, [p.path, ...(patch.extraFolders || (Array.isArray(p.extraFolders) ? p.extraFolders : []))]);
    } else if ("extraFolders" in body && p.plannedPath && !folderInside(p.plannedPath, p.path) && !patch.extraFolders.some((f) => folderInside(p.plannedPath, f))) {
      // the plan file lived in an extra folder that was just removed: forget it (it would no longer be a granted folder)
      patch.plannedPath = null;
      for (const f of patch.extraFolders) if (fs.existsSync(path.join(f, "planned.md"))) {
        patch.plannedPath = path.join(f, "planned.md");
        break;
      }
    }
    if ("studio" in body) patch.studio = normalizeProjectStudio(body.studio, { prev: p.studio, strict: true });
    if (!Object.keys(patch).length) throw new Error("nothing to update (name, pinned, extraFolders or plannedPath)");
    const previous = { ...p };
    Object.assign(p, patch);
    try {
      this.save();
    } catch (e) {
      for (const k of Object.keys(p)) delete p[k];
      Object.assign(p, previous);
      throw e;
    }
    this.emit("project", p);
    return p;
  }

  /**
   * Remove a project from the list. Files on disk are NEVER touched. Its threads are kept and become unassigned
   * (projectId null) so no chat history is lost; the active project moves to the next one (or none).
   */
  removeProject(id) {
    const p = this.getProject(id);
    if (!p) throw Object.assign(new Error("unknown project"), { status: 404 });
    const before = { projects: [...this.state.projects], active: this.state.activeProjectId, threads: this.state.threads.filter((t) => t.projectId === id).map((t) => t.id) };
    const bgs = this.state.settings.projectBackgrounds;
    const bg = bgs?.[id]; // v1.2.30: its project background goes too
    this.state.projects = this.state.projects.filter((x) => x.id !== id);
    for (const t of this.state.threads) if (t.projectId === id) t.projectId = null;
    if (this.state.activeProjectId === id) this.state.activeProjectId = this.state.projects[0]?.id || null;
    if (bg) {
      this.state.settings.projectBackgrounds = { ...bgs };
      delete this.state.settings.projectBackgrounds[id];
    }
    try { this.save(); } catch (e) {
      this.state.projects = before.projects;
      this.state.activeProjectId = before.active;
      for (const t of this.state.threads) if (before.threads.includes(t.id)) t.projectId = id;
      if (bg) this.state.settings.projectBackgrounds = bgs;
      throw e;
    }
    if (bg) { try { clearPanelImage(this.dataDir, bgImageKey("project", id)); } catch { /* best-effort */ } }
    this.emit("project", { id, removed: true, activeProjectId: this.state.activeProjectId });
    return { ok: true, id, activeProjectId: this.state.activeProjectId, unassignedThreads: before.threads.length };
  }

  // ==== Extensions and imported CLI chats ====

  getExtensions() { return normalizeExtensions(this.state.settings.extensions); }

  setExtensions(ext) {
    this.state.settings.extensions = normalizeExtensions(ext);
    this.save();
    this.emit("extensions", this.state.settings.extensions);
    return this.getExtensions();
  }

  findThreadByImportedKey(key) { return key ? this.state.threads.find((t) => t.importedKey === key) || null : null; }

  /**
   * Create a thread from an imported CLI chat (idempotent by importedKey). messages: [{ role: "user" | "assistant",
   * text, at }]. Returns { thread, created }. { save: false } (v1.2.3 batch auto-import) skips the state.json write;
   * the caller must call save() once after the batch.
   */
  importThread({ title, projectId = null, importedFrom, importedKey, resumeSessionId = null, importedCwd = null, messages = [] } = {}, { save = true } = {}) {
    if (!importedKey || typeof importedKey !== "string") throw new Error("importedKey required");
    const existing = this.findThreadByImportedKey(importedKey);
    if (existing) return { thread: existing, created: false };
    if (projectId && !this.getProject(projectId)) throw new Error("unknown project");
    const now = Date.now();
    const t = {
      id: newId("thr"), permissionMode: null, directModel: null, projectId: projectId || null, title: String(title || "Imported chat").slice(0, 200), createdAt: now, updatedAt: now, contextSchema: FULL_CONTEXT_SCHEMA,
      importedFrom: String(importedFrom || ""), importedKey, resumeSessionId: resumeSessionId ? String(resumeSessionId).slice(0, 200) : null,
      syncedTitle: String(title || "Imported chat").slice(0, 200), // v1.2.8: last title read from the CLI's own files
      ...(typeof importedCwd === "string" && importedCwd ? { importedCwd: importedCwd.slice(0, 1024) } : {}),
    };
    const list = importedMessageList(t, messages, now);
    // v1.2.3: real chat times (first / last turn), so the sidebar's CLI groups sort by when the chat really happened.
    const ats = list.map((m) => m.at).filter((x) => Number.isFinite(x) && x > 0);
    if (ats.length) {
      t.createdAt = Math.min(...ats);
      t.updatedAt = Math.max(...ats);
    }
    this.state.threads.push(t);
    this.state.messages[t.id] = list;
    if (save) this.save();
    this.emit("thread", t);
    return { thread: t, created: true };
  }

  /** v1.2.3: an imported thread nobody has continued inside Hivemind (every message is still an imported one). */
  isUntouchedImport(t) {
    if (!t?.importedKey || t.syncFrozen) return false;
    return (this.state.messages[t.id] || []).every((m) => m?.meta?.imported === true);
  }

  /**
   * v1.2.3 Re-scan: replace an UNTOUCHED imported thread's turns / title with a fresh read of its CLI log (keeps the
   * thread id, pin, archive and project). Returns true when refreshed. Continued threads are never rewritten.
   */
  refreshImportedThread(threadId, chat, { save = true, keepTitle = false } = {}) {
    const t = this.getThread(threadId);
    if (!t || !this.isUntouchedImport(t) || !Array.isArray(chat?.messages)) return false;
    const now = Date.now();
    const list = importedMessageList(t, chat.messages, now);
    if (!list.length) return false;
    this.state.messages[t.id] = list;
    if (chat.title && !keepTitle && !t.titleCustomized) {
      t.title = String(chat.title).slice(0, 200);
      t.syncedTitle = t.title;
    }
    const ats = list.map((m) => m.at).filter((x) => Number.isFinite(x) && x > 0);
    if (ats.length) t.updatedAt = Math.max(...ats);
    if (save) this.save();
    this.emit("thread", t);
    return true;
  }

  /** v1.2.3: the one-time re-import that follows the importCleanupV2 migration finished (or was skipped). */
  finishImportReimport(r = {}) {
    if (!this.state.importReimport) return null;
    const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
    this.state.importReimport = { pending: false, sources: this.state.importReimport.sources || [], imported: n(r.imported), skipped: n(r.skipped), at: Date.now() };
    try { this.save(); } catch { /* reported on the next save */ }
    return this.state.importReimport;
  }

  /**
   * v1.2.7 importCleanupV3: the threads still to refresh (untouched, unpinned Claude Code / Codex imports that still
   * exist). [] once the one-time refresh finished.
   */
  pendingImportRefreshV3() {
    const r = this.state.importRefreshV3;
    if (!r?.pending || !Array.isArray(r.threadIds)) return [];
    return r.threadIds.map((id) => this.getThread(id)).filter((t) => t && !t.pinned && this.isUntouchedImport(t));
  }
  /** v1.2.7: the one-time importCleanupV3 refresh finished (counts recorded, state.json written once). */
  finishImportRefreshV3(r = {}) {
    if (!this.state.importRefreshV3) return null;
    const n = (x) => (Number.isInteger(x) && x >= 0 ? x : 0);
    this.state.importRefreshV3 = { pending: false, refreshed: n(r.refreshed), failed: n(r.failed), at: Date.now() };
    try { this.save(); } catch { /* reported on the next save */ }
    return this.state.importRefreshV3;
  }

  // ==== Live sync and new messages ====

  /**
   * Live Folder Sync config. Until the user changes it, it is derived (never written): ON, watching every CLI the user
   * already brought chats from (installer "Import Chats" page, earlier imports or a custom chat folder).
   */
  getLiveSyncConfig() {
    const saved = this.state.settings.liveSync;
    if (saved && typeof saved === "object") {
      try { return { ...normalizeLiveSync({}, saved), explicit: true }; } catch { /* derived below */ }
    }
    const on = new Set();
    for (const s of this.state.setupPreset?.chatImport?.sources || []) if (IMPORT_SOURCES.includes(s)) on.add(s);
    for (const t of this.state.threads) {
      const src = t?.importedKey ? String(t.importedKey).slice(0, String(t.importedKey).indexOf(":")) : "";
      if (IMPORT_SOURCES.includes(src)) on.add(src);
    }
    const dirs = this.getChatImportDirs();
    for (const s of IMPORT_SOURCES) if (dirs[s]) on.add(s);
    return { enabled: true, sources: Object.fromEntries(IMPORT_SOURCES.map((s) => [s, on.has(s)])), explicit: false };
  }

  /** Validate + persist a Live Folder Sync patch ({ enabled?, sources? }). Rolled back when the save fails. */
  setLiveSyncConfig(patch = {}) {
    const { explicit: _e, ...cur } = this.getLiveSyncConfig();
    const next = normalizeLiveSync(patch, cur);
    const prev = this.state.settings.liveSync;
    this.state.settings.liveSync = next;
    try {
      this.save();
    } catch (e) {
      if (prev === undefined) delete this.state.settings.liveSync; else this.state.settings.liveSync = prev;
      throw e;
    }
    this.emit("settings", { liveSync: next });
    return { ...next, explicit: true };
  }

  /** Validate + persist custom chat folders (same rules as settings.chatImportDirs). */
  setChatImportDirs(patch = {}) {
    const next = normalizeChatImportDirs(patch, this.state.settings.chatImportDirs);
    const prev = this.state.settings.chatImportDirs;
    this.state.settings.chatImportDirs = next;
    try {
      this.save();
    } catch (e) {
      this.state.settings.chatImportDirs = prev;
      throw e;
    }
    this.emit("settings", { chatImportDirs: next });
    return { ...next };
  }

  /**
   * v1.2.8 Live Folder Sync of ONE imported thread from a fresh read of its CLI log (`chat` as returned by
   * loadChatFile). Never touches pin, project, archive, checkpoints or Hivemind-only turns (see mergeSyncedMessages);
   * the title follows the CLI only while the user has not renamed the thread. Returns { changed, added, refused? }.
   */
  liveSyncThread(threadId, chat, { save = true } = {}) {
    const t = this.getThread(threadId);
    if (!t?.importedKey || !Array.isArray(chat?.messages)) return { changed: false, added: 0, refused: "invalid" };
    const source = String(t.importedKey).slice(0, String(t.importedKey).indexOf(":"));
    const fresh = importedMessageList(t, chat.messages);
    if (!fresh.some((m) => m.role !== "system")) return { changed: false, added: 0, refused: "empty" };
    const cur = this.state.messages[t.id] || [];
    const twoWay = LIVE_SYNC_TWO_WAY.includes(source);
    let r;
    if (t.syncFrozen) {
      // Compacted / Edit & Resend: the stored history up to the cutoff is the user's and is never rebuilt (dropped
      // turns never come back). Only transcript entries with a REAL timestamp after the cutoff are merged in.
      const cutoff = Number(t.syncCutoffAt) || 0;
      const after = (m) => dated(m) && m.at > cutoff;
      const head = cur.filter((m) => !after(m));
      const tail = cur.filter(after);
      const freshAfter = fresh.filter((m, i) => dated(chat.messages[i]) && after(m));
      const rt = freshAfter.length ? mergeSyncedMessages(tail, freshAfter, { twoWay }) : { list: tail, changed: false, refused: "frozen" };
      r = { ...rt, list: [...head, ...rt.list] };
    } else r = mergeSyncedMessages(cur, fresh, { twoWay });
    let titled = false;
    const diskTitle = typeof chat.title === "string" && chat.title.trim() ? chat.title.trim().slice(0, 200) : null;
    if (diskTitle) {
      if (typeof t.syncedTitle !== "string")
        t.syncedTitle = diskTitle; // pre-1.2.8 thread: adopt as baseline, never retitle
      if (diskTitle !== t.syncedTitle) {
        if (!t.titleCustomized && t.title === t.syncedTitle) {
          t.title = diskTitle;
          titled = true;
        }
        t.syncedTitle = diskTitle;
      }
    }
    if (!r.changed && !titled) return { changed: false, added: 0, ...(r.refused ? { refused: r.refused } : {}) };
    const added = Math.max(0, r.list.length - cur.length);
    if (r.changed) {
      this.state.messages[t.id] = r.list.map((m) => (m.threadId === t.id ? m : { ...m, threadId: t.id }));
      const last = Math.max(0, ...r.list.map((m) => (Number.isFinite(m.at) ? m.at : 0)));
      if (last > (Number(t.updatedAt) || 0)) t.updatedAt = last;
    }
    t.syncedAt = Date.now();
    if (save) this.save();
    this.emit("thread", t);
    return { changed: true, added };
  }

  addMessage(threadId, { role, text, meta = {}, usage = null }) {
    const t = this.getThread(threadId);
    if (!t) throw new Error("unknown thread");
    const msg = { id: newId("msg"), threadId, role, text: String(text ?? ""), meta, at: Date.now() };
    const u = normalizeUsage(usage);
    if (u) msg.usage = u; // v1.2.5 real CLI token / cost usage of the turn that produced this message
    if (u && this.storage === "sqlite") { // v2.0 Phase 1 usage ledger (Phase 2 reads it; never blocks the message)
      const w = meta?.workerId ? this.state.workers.find((x) => x?.id === meta.workerId) : null;
      this.recordUsage({ at: msg.at, projectId: t.projectId || null, threadId, workerId: meta?.workerId || null, provider: meta?.providerId || w?.providerId || null, model: meta?.model || w?.model || null, taskType: w?.taskType || (role === "queen" ? "queen" : meta?.direct ? "direct" : null), durationMs: meta?.durationMs, ...u });
    }
    const list = (this.state.messages[threadId] ||= []);
    // v1.2.7: the first user message of a "New chat" names the thread (never touches imported / renamed threads)
    if (role === "user" && !t.importedKey && isPlaceholderTitle(t.title) && !list.some((m) => m.role === "user")) {
      const title = autoTitleFrom(msg.text);
      if (title) {
        t.title = title;
        this.emit("thread", t);
      }
    }
    list.push(msg);
    t.updatedAt = msg.at;
    // v1.2.19: the user moved on - the old next-prompt suggestion no longer applies
    if (role === "user" && t.nextSuggestion != null) {
      t.nextSuggestion = null;
      this.emit("thread", t);
    }
    // v2.4.2 (DAT-06): O(1) - one message row + one thread header row, never a rewrite of every thread / message
    this.saveRows({ messages: [[threadId, msg.id]], threads: [threadId] });
    this.emit("message", msg);
    // v1.2.8: a Hivemind turn on an Antigravity-imported thread refreshes its catch-up handoff file (deferred, error-safe)
    try { if (shouldAutoHandoff(t, msg)) this.queueHandoff(t.id); } catch { /* never breaks message saving */ }
    return msg;
  }

  /** v1.2.15: merge a patch into one message's meta (inline permission cards). Emits "message_meta". */
  updateMessageMeta(threadId, messageId, patch = {}) {
    const msg = (this.state.messages[threadId] || []).find((m) => m?.id === messageId);
    if (!msg) throw Object.assign(new Error("unknown message"), { status: 404 });
    const prev = msg.meta;
    msg.meta = { ...(msg.meta || {}), ...patch };
    try {
      this.saveRows({ messages: [[threadId, messageId]] });
    } catch (e) {
      msg.meta = prev;
      throw e;
    }
    this.emit("message_meta", { id: msg.id, threadId, meta: msg.meta });
    return msg;
  }

  // ---- Catch-up file for Antigravity ----

  /** Schedule a non-blocking refresh of a thread's handoff file (coalesced; runs off the request path). */
  queueHandoff(threadId) {
    this.handoffPending.add(threadId);
    if (this.handoffTimer) return;
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = null;
      this.flushHandoffs();
    }, this.handoffDelayMs);
    this.handoffTimer.unref?.();
  }

  /** Write every pending handoff now. Errors are swallowed per thread. Returns [{ threadId, ok, path?, error? }]. */
  flushHandoffs() {
    if (this.handoffTimer) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = null;
    }
    const ids = [...this.handoffPending];
    this.handoffPending.clear();
    const out = [];
    for (const id of ids) {
      if (!this.getThread(id)) continue;
      try { const r = writeHandoff(this, id); out.push({ threadId: id, ok: true, path: r.path, newTurnsCount: r.newTurnsCount }); } catch (e) { out.push({ threadId: id, ok: false, error: String(e?.message || e) }); }
    }
    return out;
  }

  /** On-demand handoff for any thread (GET /api/threads/:id/handoff). Throws on unknown thread / write failure. */
  writeHandoff(threadId) {
    this.handoffPending.delete(threadId);
    return writeHandoff(this, threadId);
  }

  getMessages(threadId) { return this.state.messages[threadId] || []; }

  // ==== Rewriting history — sessions, edit and resend, compaction (DAT-01) ====

  /** Remember the real CLI session id (Claude Code session_id / Codex thread_id) for this thread + runner. */
  setCliSession(threadId, runner, sessionId, model = undefined) {
    const t = this.getThread(threadId);
    if (!t || !isSessionKey(runner)) return null;
    const id = typeof sessionId === "string" && SESSION_ID_RE.test(sessionId) ? sessionId : null;
    const cur = t.cliSessions && typeof t.cliSessions === "object" ? t.cliSessions : {};
    // v2.5.0 warm session model pinning: thread.cliSessionModels[runner] = the model this native session STARTED with,
    // so a background model catalog refresh keeps a resumed session on it until a fresh session begins.
    const models = t.cliSessionModels && typeof t.cliSessionModels === "object" ? t.cliSessionModels : {};
    const wantModel = id && typeof model === "string" && SESSION_MODEL_RE.test(model) ? model : null;
    const sameId = (cur[runner] || null) === id;
    if (sameId && (!id || !wantModel || models[runner])) return cur;
    const next = { ...cur };
    if (id) next[runner] = id; else delete next[runner];
    const nextModels = { ...models };
    if (id && wantModel && (!sameId || !models[runner])) nextModels[runner] = wantModel;
    else if (!sameId) delete nextModels[runner];
    this.updateThread(threadId, { cliSessions: next, cliSessionModels: nextModels, contextSchema: FULL_CONTEXT_SCHEMA });
    return next;
  }

  /** v2.5.0: the model the thread's stored native session for `runner` started with (null = unknown / no session). */
  cliSessionModelFor(threadId, runner) {
    const t = this.getThread(threadId);
    if (!t || !isSessionKey(runner)) return null;
    const own = t.cliSessions?.[runner];
    if (typeof own !== "string" || !SESSION_ID_RE.test(own)) return null;
    const m = t.cliSessionModels?.[runner];
    return typeof m === "string" && SESSION_MODEL_RE.test(m) ? m : null;
  }

  /** The stored CLI session id for this thread + runner (untouched imported Claude / Codex archives fall back to their own id). */
  cliSessionFor(threadId, runner) {
    const t = this.getThread(threadId);
    if (!t || !isSessionKey(runner)) return null;
    const own = t.cliSessions?.[runner];
    if (typeof own === "string" && SESSION_ID_RE.test(own)) return own;
    if (runner.startsWith("direct:")) return null; // the imported session fallback is decided by the orchestrator
    if (t.importedFrom === runner && typeof t.resumeSessionId === "string" && SESSION_ID_RE.test(t.resumeSessionId)) {
      // Ignore trailing user/system messages (the new prompt is persisted before runQueen), matching directResumeId().
      const list = this.getMessages(threadId);
      let lastReply = null;
      for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (m && m.role !== "user" && m.role !== "system") {
          lastReply = m;
          break;
        }
      }
      if (!lastReply || lastReply.meta?.imported === true) return t.resumeSessionId;
    }
    return null;
  }

  /**
   * Edit & Resend: replace the user message at `index` with `text`, drop every later message, and clear the thread's
   * stored CLI sessions (their native history still contains the dropped turns). Returns { thread, message, removed }.
   */
  editResend(threadId, index, text) {
    const t = this.getThread(threadId);
    if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (t.pendingApproval) throw Object.assign(new Error("Resolve the pending plan first"), { status: 409 });
    const all = this.getMessages(threadId);
    if (!Number.isInteger(index) || index < 0 || index >= all.length)
      throw new Error(`index must be an integer from 0 to ${Math.max(0, all.length - 1)}`);
    const orig = all[index];
    if (orig?.role !== "user") throw new Error("only a user message can be edited and resent");
    if (typeof text !== "string" || !text.trim()) throw new Error("text required");
    const now = Date.now();
    // routed: a resend is re-routed (or not) from scratch, so a stale "⚡ Routed to …" pill never sticks.
    const { imported: _imp, routed: _r, ...meta } = orig.meta && typeof orig.meta === "object" ? orig.meta : {};
    const edited = { ...orig, text: text.slice(0, 200_000), at: now, meta: { ...meta, edited: true, editedAt: now } };
    delete edited.usage;
    const prev = { list: all, cli: t.cliSessions, resume: t.resumeSessionId, updatedAt: t.updatedAt, frozen: this.freezeSync(t, now) };
    this.state.messages[threadId] = [...all.slice(0, index), edited];
    t.cliSessions = {};
    if (t.resumeSessionId) t.resumeSessionId = null;
    t.contextSchema = FULL_CONTEXT_SCHEMA;
    t.updatedAt = now;
    try { this.save(); } catch (e) {
      this.state.messages[threadId] = prev.list;
      t.cliSessions = prev.cli;
      t.resumeSessionId = prev.resume;
      t.updatedAt = prev.updatedAt;
      this.unfreezeSync(t, prev.frozen);
      throw e;
    }
    this.emit("thread", t);
    this.emit("state", { threadId, messages: index + 1 });
    return { thread: t, message: edited, removed: all.length - index - 1 };
  }

  /**
   * v2.5.0 (MOD-01) non-destructive "Retry with <model>": resolve the failed run's own prompt for an unsupported-model
   * notice WITHOUT touching the transcript (no truncation, no CLI session reset — unlike editResend()). Only valid for
   * a notice that carries an explicit `retryModel`, has not been retried yet and matches the client's `fallbackModel`.
   * Returns { notice, info, user } (pure read); the caller re-submits `user.text` as a NEW message at the end.
   */
  unsupportedRetryTarget(threadId, messageId, fallbackModel) {
    const t = this.getThread(threadId);
    if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (t.importedFrom) throw Object.assign(new Error("imported chats are read-only"), { status: 400 });
    if (t.pendingApproval) throw Object.assign(new Error("Resolve the pending plan first"), { status: 409 });
    const all = this.getMessages(threadId);
    const idx = typeof messageId === "string" && messageId ? all.findIndex((m) => m?.id === messageId) : -1;
    const notice = idx >= 0 ? all[idx] : null;
    const info = notice?.role === "system" && notice.meta?.unsupportedModel && typeof notice.meta.unsupportedModel === "object" ? notice.meta.unsupportedModel : null;
    if (!info) throw Object.assign(new Error("not an unsupported-model notice"), { status: 400 });
    if (info.retried) throw Object.assign(new Error("this failed run was already retried"), { status: 409 });
    const target = typeof info.retryModel === "string" && info.retryModel ? info.retryModel : null;
    if (!target) throw Object.assign(new Error("no fallback model was suggested for this run"), { status: 400 });
    if (typeof fallbackModel !== "string" || fallbackModel !== target) throw Object.assign(new Error("fallbackModel does not match the suggested model"), { status: 400 });
    let user = null;
    for (let i = idx - 1; i >= 0; i--) {
      if (all[i]?.role === "user") {
        user = all[i];
        break;
      }
    }
    if (!user || !String(user.text || "").trim())
      throw Object.assign(new Error("no prompt found for the failed run"), { status: 400 });
    return { notice, info, user };
  }

  /** Full-text search over every thread's message bodies (newest threads first). */
  searchMessages(q, opts = {}) { return searchMessages(this.state, q, opts); }

  /** v1.2.5 Review Council: record one reviewer's scorecard on a worker (replaces that reviewer's earlier card). */
  recordReview(workerId, review) {
    const w = this.getWorker(workerId);
    const r = normalizeReview(review);
    if (!w || !r) return null;
    const list = (Array.isArray(w.reviews) ? w.reviews : []).filter((x) => x?.seat !== r.seat);
    return this.upsertWorker({ id: workerId, reviews: [...list, r].slice(-10), reviewVerdict: r.verdict, reviewScore: r.score });
  }

  /**
   * v1.2.8: an imported thread whose history the user reshaped (Compact / Edit & Resend) is frozen for Live Folder
   * Sync: syncFrozen + syncCutoffAt are persisted on the thread so a later sync never re-adds the dropped turns.
   * Returns the previous flags (for rollback).
   */
  freezeSync(t, now = Date.now()) {
    const prev = { syncFrozen: t.syncFrozen, syncCutoffAt: t.syncCutoffAt };
    if (t.importedKey) {
      t.syncFrozen = true;
      t.syncCutoffAt = now;
    }
    return prev;
  }

  unfreezeSync(t, prev) {
    for (const k of ["syncFrozen", "syncCutoffAt"]) { if (prev?.[k] === undefined) delete t[k]; else t[k] = prev[k]; }
  }

  /**
   * v1.2.2 / v1.3.0 / v2.2.1 / v2.4.2 (DAT-01): replace a thread's message list (auto-compact / Compact now).
   * Non-destructive compaction: before replacing messages with a compacted summary, the FULL prior transcript is
   * appended as a new snapshot - in SQLite mode to the append-only `compacted_archives` table (the thread keeps only
   * `compactedArchiveMeta` { count, latestAt }), in JSON mode to `t.compactedArchive`. Every snapshot is kept forever:
   * there is no cap, so compaction #N never deletes the original transcript.
   * Clears stored CLI sessions so resumed Claude/Codex sessions never stay stuck on old uncompacted context.
   */
  setMessages(threadId, list) {
    const t = this.getThread(threadId);
    if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
    if (!Array.isArray(list)) throw new Error("messages must be an array");
    const prev = this.state.messages[threadId];
    const prevCli = t.cliSessions;
    const prevResume = t.resumeSessionId;
    const prevHash = t.queenCtxHash;
    const prevArchive = Array.isArray(t.compactedArchive) ? [...t.compactedArchive] : undefined;
    const prevArchiveMeta = t.compactedArchiveMeta;
    const frozen = this.freezeSync(t);
    if (list[0]?.meta?.compacted === true && Array.isArray(prev) && prev.length > list.length) {
      const snap = { at: Date.now(), count: prev.length, summary: typeof list[0]?.text === "string" ? list[0].text : null, messages: prev.map((m) => ({ ...m })) };
      if (this.db) {
        // durable first: if this INSERT fails nothing below runs and the transcript stays untouched
        appendCompactedArchive(this.db, { threadId, compactedAt: snap.at, summary: snap.summary, messages: snap.messages });
        t.compactedArchiveMeta = compactedArchiveMeta(this.db, threadId);
      } else {
        t.compactedArchive = [...(Array.isArray(t.compactedArchive) ? t.compactedArchive : []), snap];
        t.compactedArchiveMeta = { count: t.compactedArchive.length, latestAt: snap.at };
      }
    }
    this.state.messages[threadId] = list.map((m) => ({ ...m, threadId }));
    t.cliSessions = {};
    if (t.resumeSessionId) t.resumeSessionId = null;
    if ("queenCtxHash" in t) delete t.queenCtxHash;
    t.contextSchema = FULL_CONTEXT_SCHEMA;
    try { this.save(); } catch (e) {
      this.state.messages[threadId] = prev;
      if (prevCli === undefined) delete t.cliSessions; else t.cliSessions = prevCli;
      if (prevResume === undefined) delete t.resumeSessionId; else t.resumeSessionId = prevResume;
      if (prevHash !== undefined) t.queenCtxHash = prevHash;
      if (prevArchive === undefined) delete t.compactedArchive; else t.compactedArchive = prevArchive;
      if (prevArchiveMeta === undefined) delete t.compactedArchiveMeta; else t.compactedArchiveMeta = prevArchiveMeta;
      this.unfreezeSync(t, frozen);
      throw e;
    }
    this.emit("thread", t);
    this.emit("state", { threadId, messages: this.state.messages[threadId].length });
    return this.state.messages[threadId];
  }

  /**
   * v2.2.1 / v2.4.2 (DAT-01): EVERY archived pre-compaction snapshot of a thread, oldest first (read-only copies):
   * from `compacted_archives` in SQLite mode (plus any not-yet-migrated legacy array), else `t.compactedArchive`.
   */
  getCompactedArchive(threadId) {
    const t = this.getThread(threadId);
    if (!t) throw Object.assign(new Error("unknown thread"), { status: 404 });
    const legacy = Array.isArray(t.compactedArchive) ? t.compactedArchive.map((s) => ({ ...s, messages: [...(s.messages || [])] })) : [];
    if (!this.db) return legacy;
    return [...legacy, ...readCompactedArchives(this.db, threadId)];
  }

  // ==== Bees and snapshots — bee records, and what the UI loads (DAT-08) ====

  upsertWorker(w, { defer = null } = {}) {
    const i = this.state.workers.findIndex((x) => x.id === w.id);
    const prevStatus = i >= 0 ? this.state.workers[i]?.status : null;
    const rec = { ...(i >= 0 ? this.state.workers[i] : {}), ...w, updatedAt: Date.now() };
    if (i >= 0) this.state.workers[i] = rec; else this.state.workers.push(rec);
    const dropped = capWorkerHistory(this.state); // v1.2.30: finished history is kept (the old 200-record cut is gone)
    // A new status is written at once, so a crash never brings back a bee that had already finished. Progress ticks may wait.
    const statusChanged = i < 0 || (w.status !== undefined && w.status !== prevStatus);
    const immediate = defer === false || (defer !== true && statusChanged);
    // v2.4.2 (DAT-06): only this worker's row (plus a prune when the history cap dropped records), never all 500
    const rows = { workers: [rec.id], pruneWorkers: dropped > 0 };
    if (immediate) this.saveRows(rows); else this.scheduleRows(rows);
    this.emit("worker", rec);
    return rec;
  }

  getWorker(id) { return this.state.workers.find((w) => w.id === id) || null; }

  /** Shared Antigravity board (read-only view; the shared worker list is never rewritten by this app). */
  sharedBoard() {
    if (!this.syncOn) return null;
    const s = this.readSwarmState();
    if (!s) return null;
    const workers = Array.isArray(s.workers) ? s.workers : [];
    return { title: s.title || "", wave: s.wave ?? null, protocol: s.protocol || null, workerCount: workers.length, active: workers.filter((w) => w && w.status === "working").map((w) => ({ id: w.id, status: w.status, model: w.model || w.provider || "" })).slice(0, 20) };
  }

  snapshot() {
    const hidden = this.state.threads.filter((t) => !isUserVisibleThread(t)).map((t) => t?.id);
    return {
      ...this.state,
      ...(hidden.length ? { threads: this.state.threads.filter(isUserVisibleThread), messages: Object.fromEntries(Object.entries(this.state.messages).filter(([id]) => !hidden.includes(id))) } : {}),
      studioSummary: this.studioSummaries(), // v2.6.0: names, counts and statuses only
      protocol: this.getProtocol(),
      dataDir: this.dataDir,
      storage: this.syncOn ? "antigravity-sync" : "standalone",
    };
  }

  /**
   * v2.4.2 (DAT-08): slim GET /api/state?compact=1 payload. Only the requested (open) threads ship their full
   * messages[]; every other thread ships a tiny tail (compactMessageTail()) plus messageCount, and older finished bees
   * ship a head + tail of their output (compactWorkerOutput()). Bare snapshot() stays the full, unchanged payload.
   */
  compactSnapshot({ threadIds = [] } = {}) {
    const snap = this.snapshot(); // v2.6.0: hidden department threads are already filtered out here
    const full = new Set((Array.isArray(threadIds) ? threadIds : []).filter((id) => typeof id === "string" && Array.isArray(snap.messages[id])));
    const messages = {};
    for (const [tid, list] of Object.entries(snap.messages)) messages[tid] = full.has(tid) || !Array.isArray(list) ? list : compactMessageTail(list);
    const threads = snap.threads.map((t) => {
      const { compactedArchive: _legacyArchive, ...rest } = t || {};
      return { ...rest, messageCount: (this.state.messages[t?.id] || []).length };
    });
    return { ...snap, threads, messages, workers: compactWorkersForState(this.state.workers), compact: true, fullThreadIds: [...full] };
  }
}

/** v2.4.2 (DAT-08): how many trailing messages an inactive thread ships in a compact snapshot. */
export const COMPACT_TAIL_MESSAGES = 3;
/** ...plus every permission / choice card among this many newest messages (board "awaiting you" reads the last 40). */
export const COMPACT_TAIL_CARD_SCAN = 40;
/** Finished bees beyond this many newest ones ship a head + tail of their output in a compact snapshot. */
export const COMPACT_FULL_FINISHED_WORKERS = 10;
/** Chars of an older finished bee's output kept in a compact snapshot (its first line, for the Bees list summary). */
export const COMPACT_OUTPUT_HEAD = 200;

/** The newest few messages + every permission / choice card among the newest COMPACT_TAIL_CARD_SCAN (order kept). */
export function compactMessageTail(list) {
  if (!Array.isArray(list) || list.length <= COMPACT_TAIL_MESSAGES) return Array.isArray(list) ? list : [];
  const from = Math.max(0, list.length - COMPACT_TAIL_CARD_SCAN);
  const keepFrom = list.length - COMPACT_TAIL_MESSAGES;
  const out = [];
  for (let i = from; i < list.length; i++) {
    const m = list[i];
    if (i >= keepFrom || m?.meta?.permission || m?.meta?.questions) out.push(m);
  }
  return out;
}

/**
 * Older finished bee: its (up to 64 KB) output becomes only its first line (outputOmitted + outputChars); the bee
 * inspector fetches the full record on demand from GET /api/workers/:id.
 */
export function compactWorkerOutput(w) {
  const out = typeof w?.output === "string" ? w.output : null;
  if (!out || out.length <= COMPACT_OUTPUT_HEAD) return w;
  return { ...w, output: out.slice(0, COMPACT_OUTPUT_HEAD), outputOmitted: true, outputChars: out.length };
}

/** Live / queued bees and the newest COMPACT_FULL_FINISHED_WORKERS finished ones stay whole; older ones are slimmed. */
export function compactWorkersForState(workers) {
  const list = Array.isArray(workers) ? workers : [];
  const recent = new Set(list.filter((w) => !STALE_WORKER_STATUSES.includes(w?.status))
    .sort((a, b) => workerFinishedMs(b) - workerFinishedMs(a)).slice(0, COMPACT_FULL_FINISHED_WORKERS));
  return list.map((w) => (STALE_WORKER_STATUSES.includes(w?.status) || recent.has(w) ? w : compactWorkerOutput(w)));
}

// ==== planned.md — change single lines, and never guess which one was meant ====

/**
 * Apply structured ops from the Queen Bee to a planned.md file.
 * payload: { queenSignedOff: boolean, ops: [
 *   { op: "tick", match: "substring of an unchecked item" },
 *   { op: "untick", match: "..." },
 *   { op: "append_wave", title: "Wave 3 - ...", items: ["...", "..."] },
 *   { op: "append_item", heading: "exact heading text", text: "..." } ] }
 * Ticks require queenSignedOff === true. Ambiguous or missing matches are skipped, never guessed.
 * Untouched lines (and the file's line endings) are preserved byte-for-byte. A .bak copy is written first.
 */
export function applyPlannedOps(plannedPath, payload, opts = {}) {
  const ops = Array.isArray(payload) ? payload : (payload?.ops || []);
  const signedOff = (Array.isArray(payload) ? opts.queenSignedOff : payload?.queenSignedOff) === true;
  const result = { ok: true, applied: [], skipped: [], path: plannedPath, written: false };
  if (!fs.existsSync(plannedPath)) return { ...result, ok: false, error: "planned.md not found" };
  const original = fs.readFileSync(plannedPath, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const trailing = original.endsWith(eol);
  const lines = original.split(/\r?\n/);
  if (trailing) lines.pop();

  const findItem = (match, checked) => {
    const re = checked ? /^(\s*[-*+]\s+)\[[xX]\](\s+)(.*)$/ : /^(\s*[-*+]\s+)\[ \](\s+)(.*)$/;
    const hits = [];
    lines.forEach((l, i) => {
      const m = l.match(re);
      if (m && m[3].includes(match)) hits.push(i);
    });
    return hits;
  };

  for (const op of ops) {
    const kind = op?.op;
    if (kind === "tick" || kind === "untick") {
      if (kind === "tick" && !signedOff) {
        result.skipped.push({ op, reason: "queenSignedOff is not true" });
        continue;
      }
      if (!op.match || typeof op.match !== "string") {
        result.skipped.push({ op, reason: "match text required" });
        continue;
      }
      const hits = findItem(op.match, kind === "untick");
      if (hits.length !== 1) {
        result.skipped.push({ op, reason: hits.length ? `ambiguous (${hits.length} matches)` : "no matching item" });
        continue;
      }
      const i = hits[0];
      lines[i] = kind === "tick" ? lines[i].replace(/\[ \]/, "[x]") : lines[i].replace(/\[[xX]\]/, "[ ]");
      result.applied.push({ op, line: i + 1 });
    } else if (kind === "append_wave") {
      if (!op.title || !Array.isArray(op.items)) {
        result.skipped.push({ op, reason: "title and items required" });
        continue;
      }
      if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
      lines.push(`## ${String(op.title).replace(/[\r\n]+/g, " ").trim()}`);
      for (const it of op.items) lines.push(`- [ ] ${String(it).replace(/[\r\n]+/g, " ").trim()}`);
      result.applied.push({ op });
    } else if (kind === "append_item") {
      if (!op.text) {
        result.skipped.push({ op, reason: "text required" });
        continue;
      }
      const text = `- [ ] ${String(op.text).replace(/[\r\n]+/g, " ").trim()}`;
      if (op.heading) {
        const h = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#{1,6}\s+/, "").trim() === String(op.heading).trim());
        if (h < 0) {
          result.skipped.push({ op, reason: "heading not found" });
          continue;
        }
        let j = h + 1;
        while (j < lines.length && !/^#{1,6}\s/.test(lines[j])) j++;
        let k = j;
        while (k > h + 1 && lines[k - 1].trim() === "") k--;
        lines.splice(k, 0, text);
      } else {
        lines.push(text);
      }
      result.applied.push({ op });
    } else {
      result.skipped.push({ op, reason: `unknown op '${kind}'` });
    }
  }

  if (!result.applied.length) return result;
  const next = lines.join(eol) + (trailing ? eol : "");
  if (next === original) return result;
  fs.copyFileSync(plannedPath, `${plannedPath}.bak`);
  writeFileAtomic(plannedPath, next);
  result.written = true;
  return result;
}

/** v1.2.24: toggle one checkbox line (0-based index) in planned.md, preserving line endings and writing a .bak first. */
export function togglePlannedLine(plannedPath, lineIndex, done, { expectText } = {}) {
  if (!plannedPath || !fs.existsSync(plannedPath))
    throw Object.assign(new Error("planned.md not found"), { status: 404 });
  if (!Number.isInteger(lineIndex) || lineIndex < 0)
    throw Object.assign(new Error("line must be a non-negative integer"), { status: 400 });
  if (typeof done !== "boolean") throw Object.assign(new Error("done must be true or false"), { status: 400 });
  const original = fs.readFileSync(plannedPath, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const trailing = original.endsWith(eol);
  const lines = original.split(/\r?\n/);
  if (trailing) lines.pop();
  if (lineIndex >= lines.length) throw Object.assign(new Error("line index out of range"), { status: 400 });
  const cur = lines[lineIndex];
  const cm = /^\s*[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(cur);
  if (!cm) throw Object.assign(new Error("selected line is not a checklist item"), { status: 400 });
  // v1.2.26 audit: the panel sends the item text it showed; lines shifted by a bee edit must not tick a neighbour
  if (typeof expectText === "string" && cm[2].trim() !== expectText.trim())
    throw Object.assign(new Error("planned.md changed on disk - reload the plan and try again"), { status: 409 });
  lines[lineIndex] = done ? cur.replace(/\[[ xX]\]/, "[x]") : cur.replace(/\[[ xX]\]/, "[ ]");
  const next = lines.join(eol) + (trailing ? eol : "");
  if (next !== original) {
    fs.copyFileSync(plannedPath, `${plannedPath}.bak`);
    writeFileAtomic(plannedPath, next);
  }
  return { ok: true, changed: next !== original, text: next };
}

/** v1.2.24: append a new unchecked item into a project's planned.md (creating the file or wave heading when needed). */
export function addPlannedItem(plannedPath, { waveTitle = "", text = "" } = {}) {
  if (!plannedPath) throw Object.assign(new Error("active project required"), { status: 400 });
  const cleanText = String(text || "").replace(/[\r\n]+/g, " ").trim().slice(0, 400);
  if (!cleanText) throw Object.assign(new Error("task text required"), { status: 400 });
  const cleanWave = String(waveTitle || "").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const itemLine = `- [ ] ${cleanText}`;
  if (!fs.existsSync(plannedPath)) {
    const content = `## ${cleanWave || "Wave 1"}\n${itemLine}\n`;
    writeFileAtomic(plannedPath, content);
    return { ok: true, created: true, text: content };
  }
  const original = fs.readFileSync(plannedPath, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const trailing = original.endsWith(eol);
  const lines = original.split(/\r?\n/);
  if (trailing) lines.pop();
  let h = -1;
  if (cleanWave) {
    h = lines.findIndex((l) => /^#{1,6}\s/.test(l) && l.replace(/^#{1,6}\s+/, "").trim().toLowerCase() === cleanWave.toLowerCase());
  } else {
    // Default to the last heading that already has checklist items (or the last heading overall)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^#{1,6}\s/.test(lines[i])) {
        h = i;
        break;
      }
    }
  }
  if (h >= 0) {
    let j = h + 1;
    while (j < lines.length && !/^#{1,6}\s/.test(lines[j])) j++;
    let k = j;
    while (k > h + 1 && lines[k - 1].trim() === "") k--;
    lines.splice(k, 0, itemLine);
  } else {
    if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("");
    lines.push(`## ${cleanWave || "Wave 1"}`);
    lines.push(itemLine);
  }
  const next = lines.join(eol) + eol;
  fs.copyFileSync(plannedPath, `${plannedPath}.bak`);
  writeFileAtomic(plannedPath, next);
  return { ok: true, created: false, text: next };
}

/** v1.2.24: save raw markdown to a project's planned.md (atomic write + .bak when overwriting). */
export function savePlannedText(plannedPath, content, { expectedRaw } = {}) {
  if (!plannedPath) throw Object.assign(new Error("active project required"), { status: 400 });
  if (typeof content !== "string") throw Object.assign(new Error("content must be text"), { status: 400 });
  if (content.includes("\0")) throw Object.assign(new Error("content contains invalid characters"), { status: 400 });
  if (Buffer.byteLength(content, "utf8") > 512 * 1024)
    throw Object.assign(new Error("planned.md exceeds 512 KB limit"), { status: 413 });
  if (typeof expectedRaw === "string") {
    // v1.2.26 audit: optimistic concurrency - refuse to overwrite edits a bee (or another window) made since the editor opened
    let current = "";
    try { current = fs.readFileSync(plannedPath, "utf8"); } catch { current = ""; }
    if (current !== expectedRaw && current.replace(/\r\n/g, "\n") !== expectedRaw.replace(/\r\n/g, "\n"))
      throw Object.assign(new Error("planned.md changed on disk since you opened the editor - copy your edits, reload and try again"), { status: 409 });
  }
  if (fs.existsSync(plannedPath)) fs.copyFileSync(plannedPath, `${plannedPath}.bak`);
  writeFileAtomic(plannedPath, content);
  return { ok: true, text: content };
}
