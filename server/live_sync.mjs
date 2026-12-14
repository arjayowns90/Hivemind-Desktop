// v1.2.8 Live CLI Folder Sync: keeps imported Claude Code, Codex and Antigravity chats up to date with the CLI's own
// session logs, strictly READ-ONLY on the CLI side (files under ~/.claude, ~/.codex and ~/.gemini are only stat'ed and
// read; never written, renamed, locked or deleted).
//
// - Fast incremental fingerprints: { [file]: { source, mtimeMs, size, threadId } } in <dataDir>/live_sync_index.json
//   (atomic write). A pass stat()s every candidate log and ONLY re-parses files whose mtimeMs or size changed (a log
//   that fails to parse is fingerprinted with error: true and retried only once it changes).
// - Seeding is per watched ROOT folder (seededRoots, keyed by fileKey(root)): the first pass over any folder - including
//   a custom folder added later in Settings - only baselines its existing logs (never a flood of old chats).
// - Three triggers, all pure Node fs (zero child processes, zero console windows): a non-blocking pass shortly after
//   startup, a gentle idle poll + debounced fs.watch while enabled, and an instant on-demand check of ONE thread when it
//   is opened (syncThread).
// - Merge rules live in StateStore.liveSyncThread / mergeSyncedMessages: pins, user renames (titleCustomized), projects,
//   checkpoints and Hivemind-only turns are never overwritten; a thread with a running turn is skipped until it ends;
//   a deleted CLI file never deletes the cached thread.
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  IMPORT_SOURCES, SOURCE_LABEL, ZSTD_SUPPORTED, importRoots, importRootLists, importedKey, idOf, classifyChat,
  findChatFiles, findChatFilesStrict, isTransientFsError, antigravityTranscript, loadChatFile, importChatIntoStore, AUTO_IMPORT_MAX,
} from "./chat_import.mjs";
import { writeJsonAtomic, STALE_WORKER_STATUSES } from "./state_store.mjs";

export const LIVE_SYNC_INDEX_FILE = "live_sync_index.json";
/** v1.2.26 audit R3: passes a log may hit a transient read error before it is fingerprinted as broken. */
export const LIVE_SYNC_TRANSIENT_TRIES = 3;
export const LIVE_SYNC_POLL_MS = 15_000;
/** Lighter fallback poll while fs.watch watchers are attached (they deliver changes; the poll is only a safety net). */
export const LIVE_SYNC_WATCH_POLL_MS = 60_000;
export const LIVE_SYNC_START_DELAY_MS = 1500;
export const LIVE_SYNC_DEBOUNCE_MS = 1200;
/** New chats auto-imported per pass (newest first); the rest follow on the next pass. */
export const LIVE_SYNC_NEW_PER_PASS = 50;
const YIELD_EVERY = 64;
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));
export const fileKey = (f) => (process.platform === "win32" ? path.resolve(f).toLowerCase() : path.resolve(f));

/** Pure: did a file change since its fingerprint? */
export const fingerprintChanged = (prev, st) => !prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size;

/** Lenient load of the fingerprint index (a damaged file just means "re-check everything once"). */
export function loadSyncIndex(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j && typeof j === "object" && j.files && typeof j.files === "object" && !Array.isArray(j.files)) {
      const files = {};
      for (const [k, v] of Object.entries(j.files)) {
        if (v && typeof v === "object" && IMPORT_SOURCES.includes(v.source) && Number.isFinite(v.mtimeMs) && Number.isFinite(v.size) && (v.file === undefined || typeof v.file === "string")) files[k] = v;
      }
      // legacy (pre per-root) per-source seeding, migrated to seededRoots on the next pass
      const seeded = Array.isArray(j.seeded) ? j.seeded.filter((s) => IMPORT_SOURCES.includes(s)) : [];
      const seededRoots = Array.isArray(j.seededRoots) ? [...new Set(j.seededRoots.filter((r) => typeof r === "string" && r))] : [];
      return { version: 1, files, seeded, seededRoots };
    }
  } catch { /* missing or damaged */ }
  return { version: 1, files: {}, seeded: [], seededRoots: [] };
}

/**
 * Validate a custom CLI folder for Live Folder Sync: absolute, no ".." traversal segments, no control / reserved
 * characters, and an existing directory. Returns the normalized path, "" for empty, or throws a clean 400 error.
 */
export function validateSyncDir(v) {
  if (v == null || v === "") return "";
  if (typeof v !== "string") throw Object.assign(new Error("folder must be a string"), { status: 400 });
  const t = v.trim();
  if (!t) return "";
  if (t.split(/[\\/]+/).includes("..")) throw Object.assign(new Error("folder must not contain '..'"), { status: 400 });
  if (t.length > 1024 || /[\x00-\x1f<>"|?*]/.test(t.replace(/^[A-Za-z]:/, "")) || /^\\\\[?.]\\/.test(t)) throw Object.assign(new Error("invalid folder path"), { status: 400 });
  if (!path.isAbsolute(t) && !path.win32.isAbsolute(t)) throw Object.assign(new Error("folder must be an absolute path"), { status: 400 });
  const n = path.normalize(t);
  let st = null; try { st = fs.statSync(n); } catch { st = null; }
  if (!st?.isDirectory()) throw Object.assign(new Error("folder not found"), { status: 400 });
  return n;
}

export class LiveSync {
  /**
   * @param {object} o
   * @param {import("./state_store.mjs").StateStore} o.store
   * @param {(threadId: string) => boolean} [o.isThreadBusy] true while Hivemind runs a turn on that thread
   */
  constructor({ store, homeDir = os.homedir(), dataDir = store?.dataDir, broadcast = () => {}, isThreadBusy = () => false, pollMs = LIVE_SYNC_POLL_MS, startDelayMs = LIVE_SYNC_START_DELAY_MS, debounceMs = LIVE_SYNC_DEBOUNCE_MS, watch = true, waitFor = null, zstd = ZSTD_SUPPORTED, attachmentsDir = dataDir ? path.join(dataDir, "attachments") : null, newPerPass = LIVE_SYNC_NEW_PER_PASS } = {}) {
    this.store = store; this.homeDir = homeDir; this.broadcast = broadcast; this.busyFn = isThreadBusy;
    this.pollMs = pollMs; this.startDelayMs = startDelayMs; this.debounceMs = debounceMs; this.watchOn = watch;
    this.waitFor = waitFor; this.zstd = zstd; this.attachmentsDir = attachmentsDir; this.newPerPass = newPerPass;
    this.indexPath = path.join(dataDir, LIVE_SYNC_INDEX_FILE);
    this.index = loadSyncIndex(this.indexPath);
    this.indexDirty = false;
    this.running = null; this.rerun = false; this.stopped = true; this.closed = false; // stopped = timers off; closed = shut down
    this.timers = { start: null, poll: null, debounce: null };
    this.watchers = [];
    this.inflight = new Map(); // file -> Promise (one parse per file at a time)
    this.transientTries = new Map(); // v1.2.26 audit R3: file key -> passes that hit a transient read error
    this.deferred = new Set(); // threads skipped because a turn was running
    this.last = { at: null, durationMs: 0, result: null, error: null, reason: null };
    this.sourceAt = {};
  }

  config() { return this.store.getLiveSyncConfig(); }

  /** Per-source list of folders to watch (default folder + the custom one), only for enabled sources. */
  roots(cfg = this.config()) {
    const all = importRootLists(this.homeDir, this.store.getChatImportDirs());
    const out = {};
    for (const s of IMPORT_SOURCES) if (cfg.enabled && cfg.sources?.[s]) out[s] = all[s];
    return out;
  }

  /** True while Hivemind is running a turn (Queen / direct / worker) on the thread. */
  isBusy(threadId) {
    try { if (this.busyFn(threadId)) return true; } catch { /* treat as idle */ }
    return (this.store.state.workers || []).some((w) => w?.threadId === threadId && STALE_WORKER_STATUSES.includes(w.status));
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    if (!this.stopped || this.closed) return this;
    this.stopped = false;
    this.timers.start = setTimeout(async () => {
      this.timers.start = null;
      try { await this.waitFor; } catch { /* never blocks sync */ }
      if (this.stopped) return;
      this.syncNow({ reason: "startup" }).catch(() => {});
      this.arm();
    }, this.startDelayMs);
    this.timers.start.unref?.();
    return this;
  }

  /** (Re)arm the idle poll + folder watchers for the current config; everything is paused while disabled. */
  arm() {
    this.disarm();
    if (this.stopped) return;
    const cfg = this.config();
    if (!cfg.enabled || !Object.values(cfg.sources || {}).some(Boolean)) return;
    if (this.watchOn) {
      for (const list of Object.values(this.roots(cfg))) {
        for (const r of list) {
          let st = null; try { st = fs.statSync(r); } catch { st = null; }
          if (!st?.isDirectory()) continue;
          try {
            // Change notifications only (the folder is never opened for writing; the CLI keeps full access).
            const w = fs.watch(r, { recursive: true, persistent: false }, () => this.syncSoon());
            w.on("error", () => {
              try { w.close(); } catch { /* gone */ }
              this.watchers = this.watchers.filter((x) => x !== w);
              if (!this.watchers.length) this.armPoll(); // every watcher lost: back to the normal idle poll
            });
            this.watchers.push(w);
          } catch { /* recursive watch unsupported here: the idle poll still covers it */ }
        }
      }
    }
    this.armPoll();
  }

  /** Idle poll: LIVE_SYNC_WATCH_POLL_MS while watchers are attached, the normal pollMs when none could attach. */
  armPoll() {
    clearInterval(this.timers.poll); this.timers.poll = null;
    this.effectivePollMs = this.watchers.length > 0 ? Math.max(this.pollMs, LIVE_SYNC_WATCH_POLL_MS) : this.pollMs;
    if (this.stopped || !(this.pollMs > 0)) return;
    this.timers.poll = setInterval(() => { if (!this.running) this.syncNow({ reason: "poll" }).catch(() => {}); }, this.effectivePollMs);
    this.timers.poll.unref?.();
  }

  disarm() {
    clearInterval(this.timers.poll); this.timers.poll = null;
    clearTimeout(this.timers.debounce); this.timers.debounce = null;
    for (const w of this.watchers) { try { w.close(); } catch { /* gone */ } }
    this.watchers = [];
  }

  /** Debounced pass (folder change notifications, a finished turn that had deferred a sync). */
  syncSoon(ms = this.debounceMs) {
    if (this.stopped) return;
    clearTimeout(this.timers.debounce);
    this.timers.debounce = setTimeout(() => { this.timers.debounce = null; this.syncNow({ reason: "change" }).catch(() => {}); }, ms);
    this.timers.debounce.unref?.();
  }

  /** A turn on threadId ended: run the sync it had to skip. */
  turnFinished(threadId) { if (this.deferred.has(threadId)) this.syncSoon(250); }

  async stop() {
    this.stopped = true; this.closed = true;
    clearTimeout(this.timers.start); this.timers.start = null;
    this.disarm();
    try { await this.running; } catch { /* already reported */ }
    this.saveIndex();
  }

  /** Config changed (toggle / folders): re-arm the timers + watchers and sync right away. */
  async reconfigure() {
    this.arm();
    if (this.stopped) return this.status();
    await this.syncNow({ reason: "config" });
    return this.status();
  }

  saveIndex() {
    if (!this.indexDirty) return;
    try { writeJsonAtomic(this.indexPath, this.index); this.indexDirty = false; } catch { /* retried on the next pass */ }
  }

  record(file, entry) { this.index.files[fileKey(file)] = entry; this.indexDirty = true; }

  // ---------------------------------------------------------------- full pass

  /** One incremental pass (coalesced: a pass requested while one runs makes it run once more). */
  syncNow({ reason = "manual" } = {}) {
    if (this.running) { this.rerun = true; return this.running; }
    this.running = (async () => {
      let out;
      try {
        do { this.rerun = false; out = await this.pass(reason); } while (this.rerun && !this.closed);
      } finally { this.running = null; }
      return out;
    })();
    return this.running;
  }

  async pass(reason) {
    const t0 = Date.now();
    const res = { reason, imported: 0, updated: 0, unchanged: 0, checked: 0, deferred: 0, removed: 0, errors: 0, threadIds: [] };
    const cfg = this.config();
    if (!cfg.enabled) { this.last = { ...this.last, reason, result: { ...res, disabled: true } }; return { ...res, disabled: true }; }
    const rootLists = this.roots(cfg);
    let budget = this.newPerPass;
    let storeDirty = false;
    this.sessionIdCache = null; // v1.2.15: re-read the Hivemind-owned session ids once per pass
    this.deferred.clear();
    for (const [source, roots] of Object.entries(rootLists)) {
      if (this.closed) break;
      // Legacy per-source seeding: every folder configured for that source at upgrade time counts as seeded.
      if (this.index.seeded.includes(source)) {
        for (const r of roots) if (!this.index.seededRoots.includes(fileKey(r))) this.index.seededRoots.push(fileKey(r));
        this.index.seeded = this.index.seeded.filter((x) => x !== source);
        this.indexDirty = true;
      }
      const fresh = new Set(roots.map(fileKey).filter((k) => !this.index.seededRoots.includes(k)));
      const seen = new Set(); const changed = [];
      const cands = [];
      // v1.2.26 audit R3: a root whose listing FAILED is neither seeded nor pruned (an unreadable folder is not empty)
      const failedRoots = new Set();
      for (const r of roots) {
        const firstPass = fresh.has(fileKey(r));
        const listing = findChatFilesStrict(source, r);
        if (!listing.ok) failedRoots.add(fileKey(r));
        for (const c of listing.files) { const k = fileKey(c.file); if (!seen.has(k)) { seen.add(k); cands.push({ c, firstPass }); } }
      }
      if (failedRoots.size) res.failedRoots = (res.failedRoots || 0) + failedRoots.size;
      for (let i = 0; i < cands.length; i++) {
        const { c, firstPass } = cands[i];
        let st = null; try { st = await fsp.stat(c.file); } catch { st = null; }
        if (!st?.isFile()) continue;
        res.checked++;
        const prev = this.index.files[fileKey(c.file)];
        if (fingerprintChanged(prev, st)) changed.push({ c, st, prev, firstPass }); else res.unchanged++;
        if ((i + 1) % YIELD_EVERY === 0) await yieldToLoop();
      }
      changed.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
      for (const ch of changed) {
        if (this.closed) break;
        try {
          const r = await this.syncFile(ch.c, ch.st, ch.prev, { firstPass: ch.firstPass, allowNew: budget > 0 });
          if (r.imported) { res.imported++; budget--; }
          if (r.updated) res.updated++;
          if (r.deferred) res.deferred++;
          if (r.threadId && (r.imported || r.updated)) { res.threadIds.push(r.threadId); storeDirty = true; }
        } catch { res.errors++; }
        await yieldToLoop();
      }
      // Fingerprints of logs that disappeared from a watched folder are forgotten; their threads stay untouched.
      const watched = roots.filter((r) => !failedRoots.has(fileKey(r))).map((r) => fileKey(r) + path.sep);
      const failedPrefixes = [...failedRoots].map((k) => k + path.sep);
      for (const [k, v] of Object.entries(this.index.files)) {
        if (v.source !== source || seen.has(k) || !watched.some((w) => k.startsWith(w))) continue;
        if (failedPrefixes.some((w) => k.startsWith(w))) continue; // nested roots: a failed one is never pruned
        if (!fs.existsSync(v.file || k)) { delete this.index.files[k]; this.indexDirty = true; res.removed++; }
      }
      if (fresh.size && !this.closed) {
        for (const k of fresh) { if (failedRoots.has(k)) continue; this.index.seededRoots.push(k); this.indexDirty = true; }
      }
      this.sourceAt[source] = Date.now();
    }
    if (storeDirty) { try { this.store.save(); } catch { res.errors++; } }
    this.saveIndex();
    res.durationMs = Date.now() - t0;
    this.last = { at: Date.now(), durationMs: res.durationMs, result: res, error: null, reason };
    if (res.threadIds.length) this.broadcast("sync", { threadIds: res.threadIds, imported: res.imported, updated: res.updated, at: this.last.at });
    return res;
  }

  /**
   * v1.2.15: every CLI session id Hivemind itself created or resumed (Queen / Direct sessions per thread, worker bee
   * sessions, and the session ids recorded on Queen replies). A log with one of these ids is Hivemind's own run, never
   * a new chat to import. Cached for one pass.
   */
  hivemindSessionIds() {
    if (this.sessionIdCache) return this.sessionIdCache;
    const ids = new Set();
    const st = this.store.state || {};
    for (const t of st.threads || []) for (const v of Object.values(t?.cliSessions || {})) if (typeof v === "string" && v) ids.add(v.toLowerCase());
    for (const w of st.workers || []) if (typeof w?.sessionId === "string" && w.sessionId) ids.add(w.sessionId.toLowerCase());
    for (const list of Object.values(st.messages || {})) {
      if (!Array.isArray(list)) continue;
      for (const m of list) { const sid = m?.meta?.cliSession?.sessionId; if (typeof sid === "string" && sid) ids.add(sid.toLowerCase()); }
    }
    this.sessionIdCache = ids;
    return ids;
  }

  /** Thread linked to one log: by importedKey, else by the fingerprint's remembered thread id. */
  threadFor(c, prev) {
    const t = this.store.findThreadByImportedKey(importedKey(c.source, idOf(c)));
    if (t) return t;
    return prev?.threadId ? this.store.getThread(prev.threadId) : null;
  }

  /** Sync one changed log. Returns { imported?, updated?, deferred?, threadId? }. Never writes to the CLI's folder. */
  async syncFile(c, st, prev, { firstPass = false, allowNew = true, save = false } = {}) {
    const k = fileKey(c.file);
    if (this.inflight.has(k)) { try { await this.inflight.get(k); } catch { /* ignore */ } return {}; }
    const base = { source: c.source, file: c.file, mtimeMs: st.mtimeMs, size: st.size };
    const job = (async () => {
      const thread = this.threadFor(c, prev);
      if (!thread) {
        // The user deleted this chat in Hivemind: never bring it back on its own.
        if (prev?.threadId || prev?.dismissed) { this.record(c.file, { ...base, threadId: null, dismissed: true }); return {}; }
        // First look at a folder: remember what is already there (no flood of old chats); only NEW activity imports.
        if (firstPass && !prev) { this.record(c.file, { ...base, threadId: null, baseline: true }); return {}; }
        // v1.2.15: Hivemind's own Queen / worker / Direct session (its id is tracked on a thread or bee): never imported
        if (this.hivemindSessionIds().has(String(idOf(c)).toLowerCase())) { this.record(c.file, { ...base, threadId: null, kind: "hivemind" }); return {}; }
        let kind = "chat";
        try { kind = (await classifyChat({ ...c, mtime: st.mtimeMs, size: st.size }, { zstd: this.zstd, throwTransient: true })).kind; } catch (e) {
          if (isTransientFsError(e)) throw e; // v1.2.26 audit R3: a locked log is retried, not filed as unreadable
          kind = "unreadable";
        }
        if (kind !== "chat") { this.record(c.file, { ...base, threadId: null, kind }); return {}; }
        if (!allowNew) return {}; // budget used up: picked up on the next pass (fingerprint not recorded)
        const chat = await loadChatFile(c, { zstd: this.zstd, attachmentsDir: this.attachmentsDir });
        if (!chat) { this.record(c.file, { ...base, threadId: null, kind: "empty" }); return {}; }
        // v1.2.15: nothing but Hivemind-internal turns once those were dropped -> Hivemind's own run
        if (chat.hivemindInternal > 0 && !chat.messages.some((m) => m.role === "user")) { this.record(c.file, { ...base, threadId: null, kind: "hivemind" }); return {}; }
        const { thread: t, created } = importChatIntoStore(this.store, chat, { save });
        this.record(c.file, { ...base, threadId: t.id });
        return created ? { imported: true, threadId: t.id } : {};
      }
      // Active-turn guard: never race a running --resume write / mid-stream reply. Retried once the turn ends.
      if (this.isBusy(thread.id)) { this.deferred.add(thread.id); return { deferred: true, threadId: thread.id }; }
      const chat = await loadChatFile(c, { zstd: this.zstd, attachmentsDir: this.attachmentsDir });
      if (this.isBusy(thread.id)) { this.deferred.add(thread.id); return { deferred: true, threadId: thread.id }; }
      if (!this.store.getThread(thread.id)) return {}; // deleted while parsing
      const r = chat ? this.store.liveSyncThread(thread.id, chat, { save }) : { changed: false };
      this.record(c.file, { ...base, threadId: thread.id });
      return r.changed ? { updated: true, threadId: thread.id, added: r.added } : { threadId: thread.id };
    })();
    this.inflight.set(k, job);
    try {
      const out = await job;
      this.transientTries.delete(k);
      return out;
    } catch (e) {
      // v1.2.26 audit R3: a TRANSIENT error (EBUSY / EPERM / EACCES / EMFILE / EIO: the CLI is writing it, AV scan, ...)
      // records nothing, so the next pass retries; only after LIVE_SYNC_TRANSIENT_TRIES passes is it filed as broken
      if (isTransientFsError(e)) {
        const n = (this.transientTries.get(k) || 0) + 1;
        if (n < LIVE_SYNC_TRANSIENT_TRIES) { this.transientTries.set(k, n); throw e; }
      }
      this.transientTries.delete(k);
      // Broken log: remember its fingerprint (error: true) so it is not re-parsed on every poll until it changes.
      const { error: _e, ...keep } = prev && typeof prev === "object" ? prev : {};
      this.record(c.file, { threadId: null, ...keep, ...base, error: true });
      throw e;
    } finally { this.inflight.delete(k); }
  }

  // ---------------------------------------------------------------- on-demand (thread opened)

  /** The log file of an imported thread (fingerprint first, then a read-only lookup in the watched folders). */
  locate(thread, roots) {
    const src = String(thread.importedKey).slice(0, String(thread.importedKey).indexOf(":"));
    const id = String(thread.importedKey).slice(src.length + 1);
    for (const [k, v] of Object.entries(this.index.files)) {
      if (v.threadId !== thread.id || typeof v.file !== "string" || !fs.existsSync(v.file)) continue;
      const root = roots.find((r) => k.startsWith(fileKey(r) + path.sep));
      if (root) return { source: src, root, file: v.file, stem: src === "antigravity" ? id : path.basename(v.file).replace(/\.jsonl(?:\.zst)?$/i, "") };
    }
    if (src === "antigravity") {
      for (const r of roots) { const f = antigravityTranscript(r, id); if (f) return { source: src, root: r, file: f, stem: id }; }
      return null;
    }
    for (const r of roots) for (const c of findChatFiles(src, r)) if (c.stem === id || idOf(c) === id) return c;
    return null;
  }

  /**
   * Instant check of ONE imported thread (it was just opened): a single stat(); the log is parsed only when it
   * changed. Returns { synced, updated?, deferred?, reason? }.
   */
  async syncThread(threadId) {
    if (this.closed) return { ok: false, skipped: "closed" };
    const t = this.store.getThread(threadId);
    if (!t) return { synced: false, reason: "unknown thread" };
    if (!t.importedKey) return { synced: false, reason: "not imported" };
    const cfg = this.config();
    const src = String(t.importedKey).slice(0, String(t.importedKey).indexOf(":"));
    if (!cfg.enabled || !cfg.sources?.[src]) return { synced: false, reason: "disabled" };
    const roots = this.roots(cfg)[src] || [];
    const c = this.locate(t, roots);
    if (!c) return { synced: false, reason: "missing" }; // deleted on disk: the cached thread stays as it is
    let st = null; try { st = await fsp.stat(c.file); } catch { st = null; }
    if (!st?.isFile()) return { synced: false, reason: "missing" };
    const prev = this.index.files[fileKey(c.file)];
    if (!fingerprintChanged(prev, st)) return { synced: true, updated: false };
    this.sessionIdCache = null;
    let r;
    try { r = await this.syncFile(c, st, prev, { save: true }); } catch {
      this.saveIndex(); // keeps the error fingerprint: not re-parsed until the log changes
      return { synced: false, reason: "unreadable" };
    }
    this.saveIndex();
    if (r.deferred) return { synced: false, deferred: true, reason: "turn running" };
    if (r.updated) this.broadcast("sync", { threadIds: [threadId], imported: 0, updated: 1, at: Date.now() });
    return { synced: true, updated: Boolean(r.updated) };
  }

  // ---------------------------------------------------------------- status

  status() {
    const cfg = this.config();
    const defaults = importRoots(this.homeDir);
    const custom = this.store.getChatImportDirs();
    const counts = {}; const threads = {};
    for (const v of Object.values(this.index.files)) counts[v.source] = (counts[v.source] || 0) + 1;
    for (const t of this.store.state.threads) { const s = t?.importedKey ? String(t.importedKey).slice(0, String(t.importedKey).indexOf(":")) : ""; if (s) threads[s] = (threads[s] || 0) + 1; }
    const sources = {};
    for (const s of IMPORT_SOURCES) {
      const dirs = importRootLists(this.homeDir, custom)[s];
      sources[s] = {
        label: SOURCE_LABEL[s], enabled: Boolean(cfg.sources?.[s]), defaultDir: defaults[s], customDir: custom[s] || "",
        folders: dirs.map((d) => { let ok = false; try { ok = fs.statSync(d).isDirectory(); } catch { ok = false; } return { path: d, exists: ok }; }),
        files: counts[s] || 0, threads: threads[s] || 0, lastSyncAt: this.sourceAt[s] || null,
      };
    }
    return {
      enabled: cfg.enabled, explicit: Boolean(cfg.explicit), running: Boolean(this.running), watching: this.watchers.length, pollMs: this.effectivePollMs || this.pollMs,
      lastSyncAt: this.last.at, lastDurationMs: this.last.durationMs, lastResult: this.last.result, sources, readOnly: true,
    };
  }
}

/** Re-exported for the API layer (per-source cap shared with the installer's one-time import). */
export { AUTO_IMPORT_MAX };
