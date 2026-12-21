// Mechanism: Data & Isolation — durable append-only compaction archives, bounded shutdown flush, complete verifiable
// streamed backups, priority-ordered rules cap, honest byte-cap Context meter, thread-pinned sends, project-scoped
// drafts/diff comments + New Chat isolation, and no personal literals in shipped code
// incremental SQLite row writes, debounced compact browser_data.json, slim sequence-guarded state refreshes
// (docs/DESIGN_RULES.md DAT-01..08, CTX-01..03).
import os from "node:os";
import { verdict, blockAfter } from "./_scan.mjs";

// DAT-04 helpers. The retired personal Stop Work default is assembled from parts so no file in this repo carries it.
const LEGACY_PERSONAL_TIME = new RegExp(String.raw`\b${"09"}:${"58"}\b`);
/** Generic / placeholder Windows account names that may appear in docs, tests and examples. */
export const SAFE_USER_NAMES = Object.freeze(["user", "users", "yourname", "your-name", "username", "alice", "bob", "test", "example", "dev", "admin", "name", "me", "default", "public", "all users", "runneradmin"]);
const WIN_USER_PATH = /\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\\/\s"'`<>|*?:;,)\]]+)/g;
const PLACEHOLDER = /[${}%<>\[\]]|\.\.\./;
const NO_PERSONAL_ROOTS = ["server", "web", "src-tauri/src", "scripts"];

export const guardMeta = {
  id: "data_safety",
  mechanism: "Data & Isolation",
  rules: [
    "data_safety:non-destructive-compaction",
    "data_safety:bounded-shutdown-flush",
    "data_safety:backup-stores-manifest",
    "data_safety:thread-pinned-before-await",
    "data_safety:project-scoped-drafts",
    "data_safety:no-personal-literals",
    "data_safety:rules-priority-cap",
    "data_safety:context-meter-byte-cap",
    "data_safety:incremental-sqlite-writes",
    "data_safety:browser-store-debounced",
    "data_safety:compact-state-sequence-guard",
  ],
};

/** The runtime OS account name when it is specific enough to be personal (>= 4 chars, not a generic name), else null. */
function personalUserName() {
  let n = "";
  try { n = String(os.userInfo().username || ""); } catch { n = ""; }
  n = n.trim().toLowerCase();
  return n.length >= 4 && !SAFE_USER_NAMES.includes(n) ? n : null;
}

export async function run(ctx) {
  const out = [];

  // DAT-01: setMessages appends the full pre-compaction transcript to the append-only compacted_archives table (JSON
  // mode: t.compactedArchive); no snapshot is ever capped / trimmed / deleted; the route returns every snapshot
  const comp = [];
  const store = ctx.text("server/state_store.mjs") || "";
  const idx = ctx.text("server/index.mjs") || "";
  const dbs = ctx.text("server/db_store.mjs") || "";
  const setMsgs = (() => { const i = store.indexOf("  setMessages(threadId, list) {"); return i < 0 ? "" : store.slice(i, store.indexOf("\n  }\n", i)); })();
  if (!/CREATE TABLE IF NOT EXISTS compacted_archives \(\s*id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, compacted_at INTEGER NOT NULL, summary TEXT,\s*message_count INTEGER NOT NULL, payload TEXT NOT NULL/.test(dbs)) comp.push("server/db_store.mjs: must create the append-only compacted_archives (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id, compacted_at, summary, message_count, payload) table");
  if (!/export function appendCompactedArchive\(/.test(dbs) || !/export function readCompactedArchives\(/.test(dbs) || !/export function migrateCompactedArchives\(/.test(dbs)) comp.push("server/db_store.mjs: must export appendCompactedArchive(), readCompactedArchives() and migrateCompactedArchives()");
  if (!/appendCompactedArchive\(this\.db,/.test(setMsgs) || !/t\.compactedArchive\s*=/.test(setMsgs)) comp.push("server/state_store.mjs: setMessages() must append the pre-compaction transcript via appendCompactedArchive(this.db, …) (JSON mode: t.compactedArchive)");
  if (!/readCompactedArchives\(this\.db, threadId\)/.test(store) || !/migrateCompactedArchives\(this\.db, this\.state\)/.test(store)) comp.push("server/state_store.mjs: getCompactedArchive() must read every snapshot from compacted_archives and legacy arrays must migrate on open");
  for (const { rel, text } of ctx.list({}).filter((f) => f.rel.startsWith("server/"))) {
    if (/compactedArchive[^;\n]*\.(?:slice\(\s*-|splice\(|shift\(\))/.test(text)) comp.push(`${rel}: destructive compactedArchive truncation (.slice(-N) / .splice / .shift) is banned — every snapshot is kept`);
    if (/(?:DELETE\s+FROM|UPDATE)\s+compacted_archives\b/i.test(text)) comp.push(`${rel}: compacted_archives is append-only (no DELETE / UPDATE)`);
  }
  if (!/getCompactedArchive\(/.test(store) || !/compacted-archive/.test(idx) || !/store\.getCompactedArchive\(mm\[1\]\)/.test(idx)) comp.push("server/index.mjs: must expose read-only /api/threads/:id/compacted-archive returning every snapshot");
  out.push(verdict("data_safety:non-destructive-compaction", comp));

  // DAT-02: kill_backend calls bounded flush_backend_before_kill() -> POST /api/shutdown
  const shut = [];
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  if (!/fn flush_backend_before_kill\(/.test(lib) || !/flush_backend_before_kill\(app\);/.test(lib)) shut.push("src-tauri/src/lib.rs: kill_backend() must call bounded flush_backend_before_kill(app) before taskkill");
  if (!/POST \/api\/shutdown[\s\S]*Content-Type: application\/json/.test(lib) || !/p === "\/api\/shutdown"/.test(idx)) shut.push("server/index.mjs & lib.rs: must pair POST /api/shutdown (with Content-Type: application/json) bounded flush");
  out.push(verdict("data_safety:bounded-shutdown-flush", shut));

  // DAT-03: complete manifest (+ plugins-v2, machine-local secrets excluded), generous ceiling, streamed gzip, surfaced skips
  const bak = [];
  const bsync = ctx.text("server/backup_sync.mjs") || "";
  const panel = ctx.text("web/backup_sync_panel.js") || "";
  const storesDecl = (/export const BACKUP_STORES = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(bsync) || [])[1] || "";
  for (const s2 of ["browser_data.json", "scheduled_tasks.json", "workflows.json", "workflow_runs.json", "rules.md", "mcp_servers.json", "adblock.json", "cli_watcher_state.json", "plugins.json"]) {
    if (!storesDecl.includes(`"${s2}"`)) bak.push(`server/backup_sync.mjs: BACKUP_STORES must register ${s2}`);
  }
  if (/remote_devices\.json|secrets\.key/.test(storesDecl)) bak.push("server/backup_sync.mjs: machine-local secrets (remote_devices.json, secrets.key) must never be in BACKUP_STORES");
  if (!/export const BACKUP_MACHINE_LOCAL = Object\.freeze\(\[[^\]]*"remote_devices\.json"/.test(bsync)) bak.push("server/backup_sync.mjs: BACKUP_MACHINE_LOCAL must document remote_devices.json as never exported");
  if (!/export const BACKUP_PLUGIN_DIR = "plugins-v2";/.test(bsync) || !/pluginFiles: await listPluginFiles\(dir\)/.test(bsync) || !/safePluginRelPath\(p\?\.path\)/.test(bsync)) bak.push("server/backup_sync.mjs: plugins-v2/ files must be backed up and restored through safePluginRelPath()");
  for (const s2 of ["collectBackupExtras", "restoreBackupExtras"]) if (!bsync.includes(s2)) bak.push(`server/backup_sync.mjs: missing ${s2}`);
  const cap = /export const BACKUP_ATT_MAX_BYTES = (\d+) \* 1024 \* 1024;/.exec(bsync);
  if (!cap || Number(cap[1]) < 512) bak.push("server/backup_sync.mjs: BACKUP_ATT_MAX_BYTES must stay a generous >= 512 MiB ceiling (no 25 MB cliff)");
  if (/gzipSync\(/.test(bsync) || !/await pipeline\(Readable\.from\(encodeBundle3\([^\n]*\), zlib\.createGzip\(\), cipher, async \(source\)/.test(bsync)) bak.push("server/backup_sync.mjs: backups must stream through zlib.createGzip() (never a blocking gzipSync)");
  if (!/skippedAttachments: ex\.skippedAttachments,\s*skippedAttachmentCount:/.test(bsync) || !/includedAttachments:/.test(bsync) || !/\.\.\.r\.report/.test(bsync)) bak.push("server/backup_sync.mjs: createEncryptedBackup() must return includedAttachments + skippedAttachments");
  if (!/maxAttachmentBytes: body\?\.maxAttachmentBytes/.test(idx)) bak.push("server/index.mjs: POST /api/backup/export must pass maxAttachmentBytes through");
  if (!/export function exportResultHtml\(/.test(panel) || !/data-bs-export-skipped/.test(panel) || !/show\(exportMsg, exportResultHtml\(/.test(panel)) bak.push("web/backup_sync_panel.js: the export result must render skipped attachments as a visible warning (exportResultHtml)");
  out.push(verdict("data_safety:backup-stores-manifest", bak));

  // DAT-05: rules cap 32K / workers 12K, project rules first, explicit truncation markers, Settings badge
  const rl = [];
  const ext = ctx.text("server/extensions.mjs") || "";
  const orch = ctx.text("server/orchestrator.mjs") || "";
  const settingsJs = ctx.text("web/settings_modal.js") || "";
  const num = (re, text) => { const m = re.exec(text); return m ? Number(m[1].replace(/_/g, "")) : 0; };
  if (num(/export const RULES_TEXT_CAP = ([\d_]+);/, ext) < 32000) rl.push("server/extensions.mjs: RULES_TEXT_CAP must be >= 32_000");
  if (num(/export const WORKER_RULES_CHARS = ([\d_]+);/, orch) < 12000) rl.push("server/orchestrator.mjs: WORKER_RULES_CHARS must be >= 12_000");
  if (!/export const RULE_SCOPE_PRIORITY = Object\.freeze\(\{ project: 0,/.test(ext)) rl.push("server/extensions.mjs: RULE_SCOPE_PRIORITY must give project rules first priority");
  if (!/rules truncated: \$\{/.test(ext) || !/rulesTruncatedMarker\(lost,/.test(ext)) rl.push("server/extensions.mjs: truncation must append an explicit …[rules truncated: N chars omitted from <file>] marker");
  if (/clipText\(rules\.text, WORKER_RULES_CHARS\)/.test(orch) || !/workerRulesText\(rules, WORKER_RULES_CHARS\)/.test(orch)) rl.push("server/orchestrator.mjs: worker rules must go through workerRulesText() (priority re-fit), never a head slice");
  if (!/omitted: active\.omitted/.test(idx)) rl.push("server/index.mjs: GET /api/rules/global must return the omitted rule files");
  if (!/data-rules-truncated/.test(settingsJs) || !/rulesTruncatedBadgeHtml\(r\.active, esc\)/.test(settingsJs)) rl.push("web/settings_modal.js: Settings must show the rules-truncated badge");
  out.push(verdict("data_safety:rules-priority-cap", rl));

  // CTX-03: the Context meter packs under the active CLI's byte cap and flags byte-cap trims
  const cm = [];
  const meter = ctx.text("server/context_meter.mjs") || "";
  const widget = ctx.text("web/context_widget.js") || "";
  if (!/export function computeThreadContext\(\{[^)]*maxPromptBytes = Infinity/.test(meter) || !/maxBytes = historyMaxBytes\) => packHistory\(all, \{[^}]*maxBytes,/.test(meter) || !/\bbyteTrimmed,/.test(meter)) cm.push("server/context_meter.mjs: computeThreadContext() must pack under maxPromptBytes and report byteTrimmed");
  if (!/maxPromptBytes: cliPromptMaxBytes\(this\.contextRunHint\(thread\)\)/.test(orch)) cm.push("server/orchestrator.mjs: threadContext() must pass the active runner's cliPromptMaxBytes into the meter");
  if (!/data-ctx-bytecap/.test(widget) || !/byteCap && level === "ok" \? "warn"/.test(widget)) cm.push("web/context_widget.js: byte-cap trims must show data-ctx-bytecap and lift the pill to warn");
  out.push(verdict("data_safety:context-meter-byte-cap", cm));

  // CTX-01: sendInner pins origThreadId before awaits and re-checks after dictation & attachments
  const pin = [];
  const app = ctx.text("web/app.js") || "";
  const sIdx = app.indexOf("async function sendInner(");
  const sendBody = sIdx >= 0 ? app.slice(sIdx, app.indexOf("const sentDraft = composer.value;", sIdx)) : "";
  if (!/const origThreadId = S\.threadId;/.test(sendBody)) pin.push("web/app.js: sendInner() must capture origThreadId before any await");
  const checks = [...sendBody.matchAll(/S\.threadId !== origThreadId/g)];
  if (checks.length < 2) pin.push("web/app.js: sendInner() must verify S.threadId === origThreadId after both stopDictate() and waitPendingAttachments()");
  // v2.4.2 (M9): the capability picker is pinned to the thread the message was typed in
  if (!/const sendThreadId = S\.threadId;[\s\S]{0,200}?await api\(`\/api\/threads\/\$\{sendThreadId\}\/message`/.test(app) || !/openCapPicker\(\{ threadId: sendThreadId,/.test(app)) pin.push("web/app.js: sendInner() must pin sendThreadId before posting and open the capability picker for THAT thread");
  const rcp = app.indexOf("async function resolveCapPicker(");
  const rcpBody = rcp >= 0 ? blockAfter(app, app.indexOf("{", rcp)) : "";
  if (!/capPickTarget\(p, \{ currentThreadId: S\.threadId/.test(rcpBody) || !/await api\(`\/api\/threads\/\$\{origThreadId\}\/message`/.test(rcpBody) || /\/api\/threads\/\$\{S\.threadId\}/.test(rcpBody)) pin.push("web/app.js: resolveCapPicker() must send only to the pinned origThreadId (capPickTarget), never the focused S.threadId");
  out.push(verdict("data_safety:thread-pinned-before-await", pin));

  // CTX-02: Plan panel parks drafts per project and diff comments use projectScopedKey
  const scope = [];
  const plan = ctx.text("web/plan_panel.js") || "";
  const bridge = ctx.text("web/v2_ui_bridge.js") || "";
  if (!/parkedDrafts\s*=\s*new Map\(\)/.test(plan)) scope.push("web/plan_panel.js: must park unsaved planned.md drafts per projectId in parkedDrafts");
  if (!/export function projectScopedKey\(/.test(bridge)) scope.push("web/v2_ui_bridge.js: must export projectScopedKey() for diff comment namespacing");
  if (!/getScope:\s*\(\)\s*=>\s*currentProjectId\(\)/.test(app)) scope.push("web/app.js: attachDiffComments() must pass project-scoped getScope");
  // v2.3 New Chat isolation: the open chat's project (currentProjectId()), never the workspace's active project
  const fnBody = (start, end) => { const i = app.indexOf(start); return i < 0 ? null : app.slice(i, app.indexOf(end, i + start.length)); };
  const notesFn = fnBody("async function loadNotes() {", "function renderHandoff(");
  if (notesFn == null || !/currentProjectId\(\)/.test(notesFn) || /activeProjectId|activeProject\(\)/.test(notesFn)) scope.push("web/app.js: loadNotes() must use currentProjectId(), never S.st.activeProjectId (New Chat isolation)");
  const termFn = fnBody("async function startTerminal(kind) {", "\n}\n");
  if (termFn == null || !/currentProjectId\(\)/.test(termFn) || !/noProject:\s*true/.test(termFn) || /activeProjectId|activeProject\(\)/.test(termFn)) scope.push("web/app.js: startTerminal() must use currentProjectId() and send noProject: true for a New Chat (never S.st.activeProjectId)");
  if (!/const linkProjectId = \(\) => currentProjectId\(\)/.test(app)) scope.push("web/app.js: linkProjectId must resolve through currentProjectId()");
  if (/projectId:\s*activeProject\(\)\?\.id/.test(app)) scope.push("web/app.js: thread creation must use currentProjectId(), never activeProject()?.id");
  const openFn = fnBody("function openThread(id) {", "\n}\n");
  if (openFn == null || !/loadNotes\(\)/.test(openFn)) scope.push("web/app.js: openThread() must re-run loadNotes() so another project's notes.md banner clears");
  const termRoute = (() => { const i = idx.indexOf('p === "/api/terminal/start"'); return i < 0 ? "" : idx.slice(i, idx.indexOf("if (m === ", i + 30)); })();
  if (!/noProject/.test(termRoute) || !/searchParams\.has\("projectId"\)/.test(termRoute) || !/homeDir/.test(termRoute)) scope.push("server/index.mjs: POST /api/terminal/start must start an explicit empty projectId / noProject request in homeDir, not the active project");
  out.push(verdict("data_safety:project-scoped-drafts", scope));

  // DAT-06: routine SQLite saves write only the changed rows; writeFullState() is reached only through save()
  const inc = [];
  const body = (text, sig, end = "\n  }\n") => { const i = text.indexOf(sig); return i < 0 ? null : text.slice(i, text.indexOf(end, i)); };
  for (const fn of ["appendMessageRow", "updateThreadMetaRow", "upsertWorkerRow", "pruneWorkerRows", "upsertKvKey", "writeRowsIncremental"]) {
    if (!new RegExp(`export function ${fn}\\(`).test(dbs)) inc.push(`server/db_store.mjs: must export ${fn}() for per-row writes`);
  }
  const addMsg = body(store, "  addMessage(threadId, {");
  if (addMsg == null || !/this\.saveRows\(\{ messages: \[\[threadId, msg\.id\]\], threads: \[threadId\] \}\)/.test(addMsg) || /this\.save\(\)/.test(addMsg)) inc.push("server/state_store.mjs: addMessage() must write one message row + one thread row via this.saveRows(...), never a whole-state this.save()");
  const upW = body(store, "  upsertWorker(w, {");
  if (upW == null || !/this\.saveRows\(rows\)/.test(upW) || !/this\.scheduleRows\(rows\)/.test(upW) || /this\.save\(\)|this\.scheduleSave\(\)/.test(upW) || !/pruneWorkers: dropped > 0/.test(upW)) inc.push("server/state_store.mjs: upsertWorker() must write only its row (saveRows / scheduleRows, prune when capped), never a whole-state save");
  const persist = body(store, "  persistDirty() {");
  if (persist == null || !/writeRowsIncremental\(this\.db,/.test(persist)) inc.push("server/state_store.mjs: persistDirty() must write pending rows through writeRowsIncremental(this.db, …)");
  const flushFn = body(store, "  flush() {");
  if (flushFn == null || !/if \(this\.dirtyFull\) this\.save\(\);/.test(flushFn) || !/this\.persistDirty\(\)/.test(flushFn)) inc.push("server/state_store.mjs: flush() must write a due full save AND every pending row synchronously");
  const fullCalls = [...store.matchAll(/writeFullState\(this\.db,/g)].length;
  const saveFn = body(store, "  save() {");
  if (fullCalls !== 1 || saveFn == null || !/writeFullState\(this\.db,/.test(saveFn)) inc.push("server/state_store.mjs: writeFullState() may only be called from save() (bulk / structural writes)");
  out.push(verdict("data_safety:incremental-sqlite-writes", inc));

  // DAT-07: compact debounced browser_data.json, download progress never hits disk, flush on exit, throttled native events
  const brw = [];
  const bstore = ctx.text("server/browser_store.mjs") || "";
  const bdata = ctx.text("web/browser_data.js") || "";
  const nb = ctx.rust("src-tauri/src/native_browser.rs") || "";
  if (/JSON\.stringify\(data, null, \d\)/.test(bstore) || !/writeFileAtomic\(dataPath, JSON\.stringify\(data\)\)/.test(bstore)) brw.push("server/browser_store.mjs: browser_data.json must be written as compact JSON.stringify(data) (no pretty-print)");
  if (!/saveTimer\.unref\?\.\(\)/.test(bstore) || !/\n    flush,\n/.test(bstore)) brw.push("server/browser_store.mjs: must debounce routine saves with an .unref()'d timer and expose flush()");
  const recH = body(bstore, "    recordHistory(entry, {", "\n    },\n");
  if (recH == null || !/scheduleSave\(\)/.test(recH) || /\bsave\(\)/.test(recH.replace(/scheduleSave\(\)/g, ""))) brw.push("server/browser_store.mjs: recordHistory() must go through the debounced scheduleSave(), never an immediate save()");
  if (!/if \(idx < 0 \|\| \(state !== prevState && DOWNLOAD_PERSIST_STATES\.includes\(state\)\)\) save\(\);/.test(bstore) || /DOWNLOAD_PERSIST_STATES = Object\.freeze\(\[[^\]]*"progress"/.test(bstore)) brw.push("server/browser_store.mjs: recordDownload() must write only new downloads and state changes, never progress ticks");
  const shutRoute = (() => { const i = idx.indexOf('p === "/api/shutdown"'); return i < 0 ? "" : idx.slice(i, idx.indexOf("return send(", i)); })();
  if (!/browserStore\.flush\(\)/.test(shutRoute) || [...idx.matchAll(/browserStore\.flush\(\)/g)].length < 2) brw.push("server/index.mjs: POST /api/shutdown and close() must call browserStore.flush()");
  if (!/if \(!isPrivate && shouldPersistDownload\(row\.state\)\)/.test(bdata) || !/visitCoalescer\.push\(/.test(bdata)) brw.push("web/browser_data.js: must post only shouldPersistDownload() states and coalesce page-load visits");
  const thr = /const DOWNLOAD_PROGRESS_MIN_INTERVAL_MS: u64 = (\d+);/.exec(nb);
  if (!thr || Number(thr[1]) < 100 || Number(thr[1]) > 1000 || !/if !download_progress_due\(last_progress\.get\(\), now\)/.test(nb)) brw.push("src-tauri/src/native_browser.rs: download progress events must be throttled through download_progress_due() (100-1000 ms)");
  out.push(verdict("data_safety:browser-store-debounced", brw));

  // DAT-08: compact /api/state for the open threads + a monotonic sequence guard in refreshState()
  const cs = [];
  const sref = ctx.text("web/state_refresh.js") || "";
  const refresh = (() => { const i = app.indexOf("async function refreshState() {"); return i < 0 ? "" : app.slice(i, app.indexOf("S.st = st;", i)); })();
  if (!/const reqSeq = stateRefreshSeq\.next\(\);[\s\S]*await api\(compactStateUrl\(openThreadIds\(\)\)\)[\s\S]*if \(!stateRefreshSeq\.accept\(reqSeq\)\) return;/.test(refresh)) cs.push("web/app.js: refreshState() must number its request before the await and drop stale responses (stateRefreshSeq.accept) before applying, requesting compactStateUrl(openThreadIds())");
  if (!/if \(!Number\.isInteger\(seq\) \|\| seq <= applied\) return false;/.test(sref)) cs.push("web/state_refresh.js: accept() must reject any request not newer than the last applied one");
  const rchat = (() => { const i = app.indexOf("function renderChat(force = false) {"); return i < 0 ? "" : app.slice(i, app.indexOf("const thr = currentThread();", i)); })();
  if (!/if \(S\.threadId && !threadMessagesLoaded\(S\.threadId\)\)[^\n]*ensureThreadMessages\(S\.threadId\); return; \}/.test(rchat)) cs.push("web/app.js: renderChat() must never render a partial (compact) thread; load it via ensureThreadMessages()");
  if (!/compact \? store\.compactSnapshot\(\{ threadIds: openIds \}\) : store\.snapshot\(\)/.test(idx)) cs.push("server/index.mjs: GET /api/state must serve store.compactSnapshot() only for ?compact=1 (bare /api/state unchanged)");
  const cSnap = body(store, "  compactSnapshot({");
  if (cSnap == null || !/compactMessageTail\(list\)/.test(cSnap) || !/compactWorkersForState\(this\.state\.workers\)/.test(cSnap) || !/fullThreadIds: \[\.\.\.full\]/.test(cSnap)) cs.push("server/state_store.mjs: compactSnapshot() must keep full lists for the open threads only and slim the rest");
  if (!/loadWorker: \(id\) => api\(`\/api\/workers\/\$\{encodeURIComponent\(id\)\}`\)/.test(app) || !/m === "GET" && \(mm = p\.match\(\/\^\\\/api\\\/workers\\\/\(\[\\w-\]\+\)\$\/\)\)/.test(idx)) cs.push("web/app.js + server/index.mjs: an omitted bee output must load on demand through GET /api/workers/:id (loadWorker)");
  out.push(verdict("data_safety:compact-state-sequence-guard", cs));

  // DAT-04: shipped code never carries personal defaults, real Windows user folders or the builder's account name
  const personal = [];
  const me = personalUserName();
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mine = me ? new RegExp(String.raw`Users(?:\\{1,2}|/)${esc(me)}(?=[\\/"'\s\`]|$)`, "i") : null;
  const lineOf = (text, i) => text.slice(0, i).split("\n").length;
  for (const { rel, text } of ctx.list({}).filter((f) => NO_PERSONAL_ROOTS.some((r) => f.rel.startsWith(`${r}/`)))) {
    const t = LEGACY_PERSONAL_TIME.exec(text);
    if (t) personal.push(`${rel}:${lineOf(text, t.index)}: retired personal time default literal (use a neutral default such as 17:00)`);
    for (const m of text.matchAll(WIN_USER_PATH)) {
      const name = m[1].toLowerCase();
      if (SAFE_USER_NAMES.includes(name) || PLACEHOLDER.test(name)) continue;
      personal.push(`${rel}:${lineOf(text, m.index)}: hardcoded Windows user folder (use os.homedir() / %USERPROFILE% or a generic placeholder name)`);
    }
    if (mine) { const u = mine.exec(text); if (u) personal.push(`${rel}:${lineOf(text, u.index)}: contains the current OS account's user folder (<runtime-username>)`); }
  }
  out.push(verdict("data_safety:no-personal-literals", personal));

  return out;
}
