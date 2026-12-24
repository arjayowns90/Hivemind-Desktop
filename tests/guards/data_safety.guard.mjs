// Mechanism: Data & Isolation — durable append-only compaction archives, bounded shutdown flush, complete verifiable
// streamed backups, priority-ordered rules cap, honest byte-cap Context meter, thread-pinned sends, project-scoped
// drafts/diff comments + New Chat isolation, and no personal literals in shipped code
// incremental SQLite row writes, debounced compact browser_data.json, slim sequence-guarded state refreshes
// (docs/DESIGN_RULES.md DAT-01..08, CTX-01..04), bounded backup hygiene (DAT-09), safe attachment GC (DAT-10) and the confined project scaffold (DAT-11).
import os from "node:os";
import { verdict, blockAfter, stripJsComments } from "./_scan.mjs";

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
    "data_safety:pill-links-standalone-only",
    "data_safety:no-personal-literals",
    "data_safety:wizard-scaffold-confined",
    "data_safety:rules-priority-cap",
    "data_safety:context-meter-byte-cap",
    "data_safety:incremental-sqlite-writes",
    "data_safety:browser-store-debounced",
    "data_safety:compact-state-sequence-guard",
    "data_safety:bounded-backup-hygiene",
    "data_safety:attachment-gc-safe",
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
    if (/UPDATE\s+compacted_archives\b/i.test(text)) comp.push(`${rel}: compacted_archives is append-only (no UPDATE)`);
    if (/DELETE\s+FROM\s+compacted_archives\b/i.test(text)) {
      const delOk = rel === "server/state_store.mjs"
        && [...text.matchAll(/DELETE\s+FROM\s+compacted_archives\b/gi)].length === 1
        && /deleteThread\(id\) \{[\s\S]{0,900}DELETE FROM compacted_archives WHERE thread_id = \?/.test(text);
      if (!delOk) comp.push(`${rel}: compacted_archives may only be deleted inside StateStore.deleteThread()`);
    }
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
  // v2.4.3 (DAT-03 extension): machine-local config + hygiene ledger / trash never travel; quarantine reconciled first
  if (!/export const BACKUP_MACHINE_LOCAL = Object\.freeze\(\[[^\]]*MACHINE_LOCAL_FILE\]\)/.test(bsync)) bak.push("server/backup_sync.mjs: BACKUP_MACHINE_LOCAL must list MACHINE_LOCAL_FILE (machine_local.json is never exported or restored)");
  if (!/export const BACKUP_DISPOSABLE = Object\.freeze\(\[HYGIENE_TRASH_DIR, HYGIENE_STATE_FILE, MODELS_CATALOG_CACHE_FILE, CLI_PLUGINS_CACHE_FILE\]\);/.test(bsync)) bak.push("server/backup_sync.mjs: BACKUP_DISPOSABLE must exclude hygiene-trash/, the hygiene ledger, the model catalog cache and the CLI plugin cache from portable backups");
  if (!/export const CLI_PLUGINS_CACHE_FILE = "cli_plugins_cache\.json";/.test(bsync) || /BACKUP_STORES = Object\.freeze\(\[[^\]]*cli_plugins_cache/.test(bsync)) bak.push("server/backup_sync.mjs: cli_plugins_cache.json must be listed in BACKUP_DISPOSABLE (never in BACKUP_STORES)");
  // v2.5.0 (MOD-02): the per-machine model catalog cache never travels in a backup
  if (!/export const MODELS_CATALOG_CACHE_FILE = "models_catalog_cache\.json";/.test(bsync) || /BACKUP_STORES = Object\.freeze\(\[[^\]]*models_catalog_cache/.test(bsync)) bak.push("server/backup_sync.mjs: models_catalog_cache.json must be listed in BACKUP_DISPOSABLE (never in BACKUP_STORES)");
  if (!/for \(const name of BACKUP_STORES\) \{\n\s*if \(NEVER_EXPORTED\.has\(name\)\) continue;/.test(bsync) || !/if \(NEVER_EXPORTED\.has\(name\) \|\| typeof extras\.stores\[name\] !== "string"\) continue;/.test(bsync)) bak.push("server/backup_sync.mjs: export and restore must skip every NEVER_EXPORTED (machine-local / disposable) store");
  const ceb = (() => { const i = bsync.indexOf("export async function createEncryptedBackup("); const b = i < 0 ? -1 : bsync.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(bsync, b + 2); })();
  if (!/hygieneLock\.run\("backup-export"/.test(ceb) || !/await reconcileQuarantineForBackup\([\s\S]*writeEncryptedBackup\(/.test(ceb)) bak.push("server/backup_sync.mjs: createEncryptedBackup() must hold the shared hygieneLock and reconcile referenced quarantined attachments BEFORE writing the export");
  if (!/export function exportResultHtml\(/.test(panel) || !/data-bs-export-skipped/.test(panel) || !/show\(exportMsg, exportResultHtml\(/.test(panel)) bak.push("web/backup_sync_panel.js: the export result must render skipped attachments as a visible warning (exportResultHtml)");
  // v2.4.5 (DAT-03 extension): snapshot digests are cached for LISTINGS only; explicit inspect, decrypt and restore
  // always read + SHA-256 the whole file
  const bsyncFn = (sig) => { const i = bsync.indexOf(sig); const b = i < 0 ? -1 : bsync.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(bsync, b + 2); };
  const dec = bsyncFn("export async function decryptBackupFile(");
  if (!/export function inspectEncryptedBackup\(filePath, \{ useCache = false(?:, now = Date\.now\(\))? \} = \{\}\)/.test(bsync)) bak.push("server/backup_sync.mjs: inspectEncryptedBackup() must default useCache to false (explicit inspect always re-hashes)");
  // v2.4.5 (Astra P2): nanosecond BigInt fingerprint, valid-only entries, bounded TTL revalidation, scan-resistant
  // admission, and symlink / reparse-point / realpath-escape rejection before any snapshot is read or cached
  const insp = bsyncFn("export function inspectEncryptedBackup(");
  if (!/fs\.statSync\(fp, \{ bigint: true \}\)/.test(bsync) || !/st\.dev\}:\$\{st\.ino\}:\$\{st\.size\}:\$\{st\.mtimeNs\}:\$\{st\.ctimeNs\}/.test(bsync)) bak.push("server/backup_sync.mjs: the snapshot digest fingerprint must use fs.statSync(p, { bigint: true }) (dev, ino, size, mtimeNs, ctimeNs)");
  if (!/result\.valid && after != null/.test(insp) || !/digestFresh\(hit, now\)/.test(insp) || !/export const DIGEST_CACHE_TTL_MS = \d/.test(bsync)) bak.push("server/backup_sync.mjs: only verified VALID snapshot digests may be cached, and every hit must be younger than DIGEST_CACHE_TTL_MS");
  if (!/if \(victim === undefined\) return false;/.test(bsyncFn("function admitDigest("))) bak.push("server/backup_sync.mjs: a full digest cache must only admit a new entry by evicting an expired one (scan resistance)");
  const lss = bsyncFn("export function listSyncSnapshots(");
  const escAt = lss.indexOf("snapshotEscapes(filePath"); const rdAt = lss.indexOf("inspectEncryptedBackup(filePath");
  if (escAt < 0 || rdAt < 0 || escAt > rdAt || !/lst\.isSymbolicLink\(\) \|\| !lst\.isFile\(\)/.test(bsyncFn("function snapshotEscapes(")) || !/!isInside\(real, root\)/.test(bsyncFn("function snapshotEscapes("))) bak.push("server/backup_sync.mjs: listSyncSnapshots() must reject symlinks / reparse points and realpath escapes (snapshotEscapes) BEFORE reading or caching a snapshot");
  if (/digestCache|useCache/.test(dec) || !/sha256: sha256\(buf\)/.test(dec)) bak.push("server/backup_sync.mjs: decryptBackupFile() (restore) must hash the full file itself and never use the listing digest cache");
  if ((bsync.match(/inspectEncryptedBackup\([^()]*\{ useCache: true \}\)/g) || []).length !== 1 || !/r = inspectEncryptedBackup\(filePath, \{ useCache: true \}\)/.test(bsyncFn("export function listSyncSnapshots("))) bak.push("server/backup_sync.mjs: only listSyncSnapshots() may read cached snapshot digests");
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
  // v2.4.5: a thread switch skipped mid-send is deferred (S.draftOwner) and finished when the send ends, so the sent
  // text never stays in (or is parked over) another thread's draft
  const swBody = (/function switchDraft\(toTid\) \{[\s\S]*?\n\}/.exec(app) || [""])[0];
  if (!/const from = S\.draftOwner \?\? \(S\.threadId \|\| ""\);/.test(swBody) || !/if \(S\.sending\) \{ if \(from !== to && S\.draftOwner == null\) S\.draftOwner = from; return; \}/.test(swBody)) pin.push("web/app.js: switchDraft() must record the box owner (S.draftOwner) when a send is in flight instead of dropping the switch");
  if (!/try \{ await sendInner\(opts\); \} finally \{ S\.sending = false; settleDraftSwitch\(\);/.test(app) || !/finally \{ S\.sending = false; settleDraftSwitch\(\); \}/.test(app)) pin.push("web/app.js: send() and startPlanRun() must finish a deferred draft switch (settleDraftSwitch()) when the send ends");
  if (!/keepComposer: composerOwner\(\) !== sendThreadId/.test(app) || /keepComposer: S\.threadId !== sendThreadId/.test(app)) pin.push("web/app.js: sendInner() must decide keepComposer by the box owner (composerOwner()), not the focused S.threadId");
  // v2.4.5 (Astra P1): a null origin (send from an empty New chat / project) is re-checked too, including after the
  // new thread is created; New Chat / project "+" / import move the box through switchDraft() (enterThreadDraft());
  // the capability picker restores / clears only its own thread; only the owning main send hands the box to a fork
  if (/origThreadId\s*&&\s*S\.threadId !== origThreadId/.test(sendBody)) pin.push("web/app.js: sendInner() must not skip the thread-switch check when origThreadId is null (empty New chat)");
  const createBody = (() => { const i = app.indexOf("if (!S.threadId) {\n      const t = await api(\"/api/threads\"", sIdx); return i < 0 ? "" : app.slice(i, app.indexOf("S.threadId = t.id;", i)); })();
  if (!/if \(S\.threadId !== origThreadId\)/.test(createBody)) pin.push("web/app.js: sendInner() must re-verify S.threadId === origThreadId after creating the new thread, before adopting it");
  for (const sig of ["async function newChatInProject(", "async function openImportedThread(", "$(\"#addThread\").onclick = async () => {"]) {
    const i = app.indexOf(sig); const body = i < 0 ? "" : blockAfter(app, app.indexOf("{", i + sig.length - 1));
    const sw = body.search(/enterThreadDraft\((?:t|th)\.id\);/); const set = body.search(/S\.threadId = (?:t|th)\.id;/);
    if (i < 0 || sw < 0 || set < 0 || sw > set) pin.push(`web/app.js: ${sig.replace(/[({].*$/, "").trim()} must move the chat box through enterThreadDraft() / switchDraft() before setting S.threadId`);
  }
  if (!/function enterThreadDraft\(id\) \{[\s\S]{0,200}?switchDraft\(id\);/.test(app)) pin.push("web/app.js: enterThreadDraft() must call switchDraft()");
  const ccp = app.indexOf("function closeCapPicker(");
  const ccpBody = ccp >= 0 ? blockAfter(app, app.indexOf("{", app.indexOf(") {", ccp))) : "";
  if (!/if \(composerOwner\(\) !== p\.threadId\) \{ restoreCapPickDraft\(p\); return; \}/.test(ccpBody)) pin.push("web/app.js: closeCapPicker({ restore }) must restore only into the picker's own thread (restoreCapPickDraft when another thread owns the box)");
  if (!/const ownsBox = composerOwner\(\) === origThreadId;[\s\S]{0,120}?if \(!ownsBox\) clearCapPickParked\(p\);/.test(rcpBody)) pin.push("web/app.js: resolveCapPicker() must clear the sent text from the picker thread's parked draft when another thread owns the box");
  const oft = app.indexOf("function openForkedThread(");
  const oftBody = oft >= 0 ? blockAfter(app, app.indexOf("{", app.indexOf(") {", oft))) : "";
  if (!/function openForkedThread\(sent, \{ ownerThreadId = null \} = \{\}\)/.test(app) || !/const boxMoves = ownerThreadId != null && S\.sending && composerOwner\(\) === ownerThreadId;/.test(oftBody) || /if \(S\.sending && S\.draftOwner != null\) S\.draftOwner = sent\.threadId/.test(oftBody) || !/openForkedThread\(sent, \{ ownerThreadId: threadId \}\)/.test(app)) pin.push("web/app.js: openForkedThread() may move the chat box to a fork only for the owning main-composer send (ownerThreadId)");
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
  // v2.5.2 (CTX-02): voice + standalone chat isolation on the server
  const voiceSrv = stripJsComments(ctx.text("server/voice.mjs") || "");
  const orchClean = stripJsComments(ctx.text("server/orchestrator.mjs") || "");
  const fnBodyAfter = (src, sig) => { const i = src.indexOf(sig); if (i < 0) return ""; const o = src.indexOf(") {", i); return o < 0 ? "" : blockAfter(src, o + 2); };
  if (/\bvoiceThread\s*\(/.test(voiceSrv)) scope.push("server/voice.mjs: voiceThread() fallback must not return (send_to_queen requires an explicit threadId)");
  const sendToQueenFn = fnBodyAfter(voiceSrv, "async function sendToQueen(");
  if (!sendToQueenFn || !/httpError\(400,/.test(sendToQueenFn) || !/httpError\(404,/.test(sendToQueenFn) || /activeProjectId/.test(sendToQueenFn)) scope.push("server/voice.mjs: sendToQueen() must require a valid threadId (400/404) and never read activeProjectId");
  const hiveStatusFn = fnBodyAfter(voiceSrv, "async function hiveStatus(");
  if (!hiveStatusFn || /activeProjectId/.test(hiveStatusFn)) scope.push("server/voice.mjs: hiveStatus() must scope to the open thread, never store.state.activeProjectId");
  const handoffBlock = (() => { const i = idx.indexOf("if (body.handoffNotes === true)"); return i < 0 ? "" : blockAfter(idx, idx.indexOf("{", i)); })();
  if (!handoffBlock || /activeProjectId/.test(handoffBlock)) scope.push("server/index.mjs: handoffNotes must use th.projectId only, never store.state.activeProjectId");
  const projForFn = fnBodyAfter(orchClean, "  projectFor(thread)");
  if (!projForFn || !/if \(!thread\) return null;/.test(projForFn) || /activeProjectId/.test(projForFn)) scope.push("server/orchestrator.mjs: projectFor(null) must return null and never fall back to activeProjectId");
  const runProvFn = fnBodyAfter(orchClean, "  async runProvider(");
  if (!runProvFn || !/if \(!cwd\) throw new Error\(/.test(runProvFn)) scope.push("server/orchestrator.mjs: runProvider() must throw when cwd is empty");
  const launchWFn = fnBodyAfter(orchClean, "  launchWorker(item,");
  const steerWFn = fnBodyAfter(orchClean, "  runSteered(item,");
  if (!/this\.standaloneCwd\(threadId\)/.test(launchWFn) || !/this\.standaloneCwd\(threadId\)/.test(steerWFn)) scope.push("server/orchestrator.mjs: launchWorker() and runSteered() must fall back to this.standaloneCwd(threadId), never undefined/process.cwd()");
  out.push(verdict("data_safety:project-scoped-drafts", scope));

  // CTX-04 (v2.6.2): the project pill links a standalone chat in place and never moves any other chat
  const link = [];
  if (!/function standaloneThread\(\) \{ const th = currentThread\(\); return th && !th\.projectId && !th\.importedFrom \? th : null; \}/.test(app)) link.push("web/app.js: standaloneThread() must be a native chat without a project");
  const items = fnBody("function projMenuItems() {", "\n}\n") || "";
  if (!/const link = standaloneThread\(\);/.test(items) || !/link \? linkThreadToProject\(link\.id, p\)\.catch\(failToast\) : selectProject\(p\.id\)/.test(items)) link.push("web/app.js: projMenuItems() links only a standalone chat, everything else switches through selectProject()");
  if (!/items = projMenuShown = projMenuItems\(\);/.test(app) || !/if \(!m\.hidden\) mirrorTopMenu\(m, items\);/.test(app)) link.push("web/app.js: #projMenu and its mirrored menu must come from the same projMenuItems() list");
  const lt = fnBody("async function linkThreadToProject(", "\n}\n") || "";
  if (!/if \(!own \|\| own\.projectId \|\| own\.importedFrom\) return selectProject\(project\.id\);/.test(lt)) link.push("web/app.js: linkThreadToProject() must never move a chat that already has a project");
  if (/openThread\(|S\.threadId = /.test(lt)) link.push("web/app.js: linkThreadToProject() must keep the open chat open");
  for (const call of ["loadGit()", "loadPlanned()", "loadNotes()", "studioProjectSwitched()", "fileExplorer?.refresh()"]) if (!lt.includes(call)) link.push(`web/app.js: linkThreadToProject() must run ${call}`);
  out.push(verdict("data_safety:pill-links-standalone-only", link));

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
  const fullCalls = [...store.matchAll(/writeFullState\((?:this\.db|target),/g)].length;
  const saveFn = body(store, "  save(");
  if (fullCalls !== 1 || saveFn == null || !/writeFullState\((?:this\.db|target),/.test(saveFn)) inc.push("server/state_store.mjs: writeFullState() may only be called from save() (bulk / structural writes)");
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

  // DAT-09: deny-list before 3 anchored grammars, 2 validated retention pools, writer-side cap, exact-name legacy profile
  const hyg = [];
  const sh = ctx.text("server/storage_hygiene.mjs") || "";
  const bodyOf = (text, sig) => { const i = text.indexOf(sig); if (i < 0) return ""; const b = text.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(text, b + 2); };
  const shFn = (sig) => bodyOf(sh, sig);
  if (!sh) hyg.push("server/storage_hygiene.mjs: the storage hygiene coordinator is missing");
  if (!sh.includes("export const DB_POOL_GRAMMAR = Object.freeze([/^hivemind\\.db\\.[\\w.-]+\\.bak$/, /^hivemind\\.db\\.bak-[\\w.-]+$/]);")) hyg.push("server/storage_hygiene.mjs: DB_POOL_GRAMMAR must be exactly the two anchored hivemind.db backup grammars");
  if (!sh.includes("export const STATE_POOL_GRAMMAR = Object.freeze([/^state\\.backup\\.[\\w.-]+\\.json$/, /^state\\.json\\.bak[\\w.-]*$/]);")) hyg.push("server/storage_hygiene.mjs: STATE_POOL_GRAMMAR must be exactly the two anchored state backup grammars");
  const denyExact = (/export const BACKUP_DENY_EXACT = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(sh) || [])[1] || "";
  for (const d of ["DB_FILENAME,", "`${DB_FILENAME}-wal`", "`${DB_FILENAME}-shm`", "LAST_GOOD_DB_NAME", "\"state.json\"", "\"v2_migrated.marker\""]) if (!denyExact.includes(d)) hyg.push(`server/storage_hygiene.mjs: BACKUP_DENY_EXACT must protect ${d.replace(/[,"`]/g, "")}`);
  const denyPat = (/export const BACKUP_DENY_PATTERNS = Object\.freeze\(\[([^\n]*)\]\);/.exec(sh) || [])[1] || "";
  for (const d of ["pre-v2-backup", "\\.corrupt", "\\.repair", "restore-staged", "\\.hmdbackup"]) if (!denyPat.includes(d)) hyg.push(`server/storage_hygiene.mjs: BACKUP_DENY_PATTERNS must protect ${d.replace(/\\/g, "")}`);
  if (!/if \(isDeniedBackupName\(n\)\) return null;\s*if \(DB_POOL_GRAMMAR\.some/.test(shFn("export function classifyBackupName("))) hyg.push("server/storage_hygiene.mjs: classifyBackupName() must run the deny-list BEFORE any grammar");
  const ab = shFn("export async function analyzeBackups(");
  if (!/\/\/ 1\) deny-list FIRST[^\n]*\n\s*if \(isDeniedBackupName\(name\)\)/.test(ab) || ab.indexOf("isDeniedBackupName(name)") > ab.indexOf("const pool = classifyBackupName(name)") || /recursive:\s*true/.test(ab) || !/st\.isSymbolicLink\(\)/.test(ab) || !/realInside\(path\.join\(dataDir, name\), dataDir\)/.test(ab)) hyg.push("server/storage_hygiene.mjs: analyzeBackups() must deny-list first, stay non-recursive, skip symlinks and keep realpath inside <dataDir>");
  if (!/export const BACKUP_KEEP_YOUNGER_MS = 14 \* DAY;/.test(sh) || !/export const BACKUP_KEEP_MIN_VALID = 3;/.test(sh) || !/for \(const pool of \["db", "state"\]\)/.test(ab) || !/if \(u\.valid\) \{ validCount\+\+; keep\.add\(u\.name\)/.test(ab) || !/const rankOf = \(st\) => Math\.max\(Number\(st\?\.birthtimeMs\) \|\| 0, Number\(st\?\.mtimeMs\) \|\| 0\);/.test(sh)) hyg.push("server/storage_hygiene.mjs: two independent pools must keep < 14 days PLUS the 3 newest VALIDATED copies ranked by max(birthtime, mtime)");
  if (!/new DatabaseSync\(fp, \{ readOnly: true \}\);[\s\S]{0,80}quickCheck\(db\);/.test(shFn("export function validateDbBackup(")) || !/JSON\.parse\(/.test(shFn("export async function validateStateBackup("))) hyg.push("server/storage_hygiene.mjs: DB copies must pass a read-only quick_check and JSON copies must parse before they count as kept");
  if (!/const sidecars = SIDECARS\.map/.test(ab) || !/for \(const name of \[unit\.name, \.\.\.\(unit\.sidecars \|\| \[\]\)\]\)/.test(sh)) hyg.push("server/storage_hygiene.mjs: -wal / -shm sidecars must be pruned with their backup as one unit");
  if (!/if \(!force && !readHygieneState\(dataDir\)\.autoCleanBackups\) return/.test(shFn("export async function enforceBackupRetention(")) || !/autoCleanBackups: false,/.test(sh)) hyg.push("server/storage_hygiene.mjs: enforceBackupRetention() must honour the initial manual Preview -> Clean gate (autoCleanBackups defaults false)");
  if (!/enforceBackupRetention\(this\.dataDir\)/.test(store) || [...bsync.matchAll(/enforceBackupRetention\(dataDir/g)].length < 2) hyg.push("server/state_store.mjs + server/backup_sync.mjs: Hivemind's own backup writers must call enforceBackupRetention() (writer-side cap)");
  if (!/VACUUM INTO/.test(shFn("export async function refreshLastGoodDb(")) || !/if \(!validateDbBackup\(tmp\)\)/.test(sh) || !/await fsp\.rename\(tmp, dest\);/.test(sh)) hyg.push("server/storage_hygiene.mjs: the weekly last-good refresh must VACUUM INTO a temp file, quick_check it and rename atomically");
  const legacyFn = shFn("async function quarantineLegacyProfile(");
  if (!/export const LEGACY_BROWSER_PROFILE_DIR = "browser-profile";/.test(sh) || !/name !== "browser-profile"/.test(legacyFn) || /startsWith\(\s*["'`]browser-profile|startsWith\(LEGACY_BROWSER_PROFILE_DIR/.test(sh) || !/cats\.includes\("legacy_browser_profile"\) && body\?\.confirm !== true/.test(sh)) hyg.push("server/storage_hygiene.mjs: legacy browser-profile/ retirement must be manual-only, confirmed and use exact name equality (never startsWith, browser-profile-native/ is untouchable)");
  if (!/timer\.unref\?\.\(\);/.test(shFn("function startSchedule(")) || !/hygiene\.stop\(\); \/\/ v2\.4\.3: storage hygiene never runs on shutdown/.test(idx) || !/export const hygieneLock = createHygieneLock\(\);/.test(sh) || !/import \{ hygieneLock,/.test(bsync)) hyg.push("server/storage_hygiene.mjs + server/index.mjs: one .unref()'d weekly timer, stopped on shutdown, sharing ONE hygieneLock with backup_sync.mjs");
  out.push(verdict("data_safety:bounded-backup-hygiene", hyg));

  // DAT-10: boot-health gate, fail-closed raw compacted_archives scan, >50% tripwire, 30-day self-healing quarantine,
  // no client-supplied deletion paths
  const gc = [];
  const raw = shFn("export async function scanCompactedArchivesRaw(");
  if (/readCompactedArchives/.test(stripJsComments(sh)) || !/SELECT id, payload FROM compacted_archives/.test(raw) || !/try \{ parsed = JSON\.parse\(String\(r\.payload\)\); \} catch \{ throw new Error/.test(raw)) gc.push("server/storage_hygiene.mjs: compacted_archives must be scanned RAW (strict JSON.parse, throw on a malformed row) and never through readCompactedArchives()");
  const refsFn = shFn("export async function collectAttachmentRefs(");
  if (!/await scanCompactedArchivesRaw\(db, refs, tick\)/.test(refsFn) || !/store\?\.state/.test(refsFn) || !/"messages"[\s\S]*"threads"[\s\S]*"workers"/.test(refsFn) || !/SELECT key, value FROM kv/.test(refsFn) || /catch \{\s*\/\*[^*]*\*\/\s*\}\s*\n\s*return refs/.test(refsFn)) gc.push("server/storage_hygiene.mjs: collectAttachmentRefs() must union in-memory state, messages / threads / workers / kv payloads and the raw archives, failing closed");
  if (!/export const ORPHAN_TRIPWIRE_RATIO = 0\.5;/.test(sh) || !/export const ORPHAN_TRIPWIRE_MIN_FILES = 20;/.test(sh) || !/inv\.ownedCount >= ORPHAN_TRIPWIRE_MIN_FILES && inv\.orphanCount \/ inv\.ownedCount > ORPHAN_TRIPWIRE_RATIO/.test(sh)) gc.push("server/storage_hygiene.mjs: an automatic sweep must abort when > 50% of >= 20 attachments look orphaned");
  const qa = shFn("async function quarantineAttachments(");
  if (!/export const QUARANTINE_TTL_MS = 30 \* DAY;/.test(sh) || !/export const ATTACHMENT_MIN_AGE_MS = 7 \* DAY;/.test(sh) || !/await fsp\.rename\(fp, path\.join\(runDir, name\)\)/.test(qa) || /fsp\.(?:unlink|rm)\(/.test(qa) || !/if \(refs\.has\(name\)\)/.test(qa)) gc.push("server/storage_hygiene.mjs: attachment GC must move (never unlink) only unreferenced owned files >= 7 days old into the 30-day quarantine");
  if (!/if \(refs\.has\(q\.name\)\)/.test(shFn("async function purgeQuarantine(")) || !/refs = await collectRefs\(\)/.test(shFn("async function purgeQuarantine("))) gc.push("server/storage_hygiene.mjs: emptying the quarantine must re-check references per file right before the final unlink");
  if (!/if \(store && \(!prov \|\| prov\.gcAllowed !== true\)\)/.test(sh) || !/this\.bootProvenance = bootProvenanceOf\(loaded\.status/.test(store) || store.indexOf("this.bootProvenance = bootProvenanceOf(") > store.indexOf("const repaired = repairStateShape(this.state);")) gc.push("server/state_store.mjs + storage_hygiene.mjs: boot provenance must be captured before repairs and gate attachment GC");
  if (!/await hygiene\.healAttachment\(am\[1\]\)/.test(idx) || !/setState\(\{ autoCleanAttachments: false, notice:/.test(shFn("async function healAttachment("))) gc.push("server/index.mjs: GET /api/attachments must self-heal from the quarantine and latch automatic attachment GC off");
  if (!/hygiene\.clean\(\{ planId: body\?\.planId, categories: body\?\.categories, action: body\?\.action, confirm: body\?\.confirm === true \}\)/.test(idx) || !/const plan = plans\.get\(/.test(sh) || !/autoCleanAttachments: false, \/\/ v2\.4\.3: opt-in/.test(sh)) gc.push("server/index.mjs + storage_hygiene.mjs: POST /api/storage/clean accepts only { planId, categories, action, confirm } (never client paths); attachment GC is opt-in");
  if (!/const WIZARD_STAGE_RE = \/\^wiz_stage_/.test(sh) || !/if \(!WIZARD_STAGE_RE\.test\(e\.name\) \|\| !e\.isDirectory\(\) \|\| e\.isSymbolicLink\(\)\) continue;/.test(sh) || !/if \(!st\?\.isDirectory\(\) \|\| now - \(Number\(st\.mtimeMs\) \|\| 0\) < STALE_TMP_MS\) continue;/.test(sh)) gc.push("server/storage_hygiene.mjs: only real wiz_stage_* folders older than 24 h may be removed (never a link, never a recent one)");
  if (!/fs\.utimesSync\(full, t, t\)/.test(ctx.text("server/chat_import.mjs") || "")) gc.push("server/chat_import.mjs: a reused content-addressed imp_<hash> attachment must be touched (utimes)");
  for (const { rel, text } of ctx.list({ under: "server", ext: ".mjs" })) {
    if (/\.pipe\(\s*res\b/.test(stripJsComments(text))) gc.push(`${rel}: bare .pipe(res) is banned — use sendFileStream() / stream.pipeline`);
  }
  out.push(verdict("data_safety:attachment-gc-safe", gc));

  // DAT-11 (v2.7.0): the Guided Project Creator writes only new folders and copies only its own images
  const wz = []; const wiz = stripJsComments(ctx.text("server/project_wizard.mjs") || "");
  const wzFn = (head) => { const i = wiz.indexOf(head); const b = i < 0 ? -1 : wiz.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(wiz, b + 2); };
  const scaffoldFn = wzFn("async function scaffold("); const readFn = wzFn("export function readConfinedImage("); const loadFn = wzFn("function loadApproved("); const targetFn = wzFn("export function validateTargetDir("); const gitFn = wzFn("async function initGit(");
  const at = (s) => scaffoldFn.indexOf(s);
  if (at("checkTarget(") < 0 || at("if (!t.ok) throw") < 0 || at("loadApproved(") < 0 || at("writeTree(") < at("loadApproved(") || at("writeTree(") < at("if (!t.ok) throw")) wz.push("server/project_wizard.mjs: scaffold() must validate the folder and every picture before writeTree()");
  if (!/unsafePathShape\(raw\)/.test(targetFn) || !/path\.parse\(parent\)\.root === parent/.test(targetFn) || (targetFn.match(/blockedFolderReason\(/g) || []).length < 2 || !/realFolderPath\(probe\)/.test(targetFn) || !/entries\.length/.test(targetFn) || !/isSymbolicLink\(\)/.test(targetFn)) wz.push("server/project_wizard.mjs: validateTargetDir() must reject unsafe shapes, roots, blocked folders (typed and real path), links and non-empty folders");
  if (!/segs\.includes\("appdata"\)/.test(wiz) || !/sensitiveFolderReason\(abs, \{ dataDir/.test(wiz)) wz.push("server/project_wizard.mjs: blockedFolderReason() must keep AppData and the shared sensitive-folder check");
  if (!/isSymbolicLink\(\)/.test(readFn) || !/insideReal\(file, r\)/.test(readFn) || !/st\.size > maxBytes/.test(readFn) || !/sniffImage\(buf, e\)/.test(readFn)) wz.push("server/project_wizard.mjs: readConfinedImage() must check links, the real folder, size and magic bytes");
  if (!/ATTACHMENT_NAME_RE\.test\(name\)/.test(loadFn) || !/readConfinedImage\(path\.join\(attDir, name\), \[attDir\]\)/.test(loadFn) || !wiz.includes("export const ATTACHMENT_NAME_RE = /^[a-zA-Z0-9._-]+\\.(png|jpg|jpeg|webp)$/;")) wz.push("server/project_wizard.mjs: approved pictures must be bare names read only from attachments/");
  if (!/fs\.existsSync\(path\.join\(target, "\.git"\)\)/.test(gitFn) || !/core\.hooksPath=/.test(gitFn) || !/user\.email=creator@local/.test(gitFn) || /"push"|--global|"remote"/.test(wiz)) wz.push("server/project_wizard.mjs: git must stay local: own .git first, no hooks, throwaway identity, no push / remote / --global");
  if (/copyFile|\bcpSync|writeFileSync\(f, data\)/.test(wiz) || !/writeFileSync\(f, data, \{ flag: "wx" \}\)/.test(wiz)) wz.push("server/project_wizard.mjs: project files are written from validated bytes with the wx flag, never copied by path");
  if (!/threadId: null, projectId: null, role: "wizard"/.test(wiz) || !/for \(const id of order\) \{[^}]*refuseIfPaused\(\);\s*const r = /.test(wiz) || !/wizardType\(typeId\); refuseIfPaused\(\);/.test(wiz) || !/customPrompt \}\); refuseIfPaused\(\);/.test(wiz) || /runSeat\(|runJobSeat\(/.test(scaffoldFn)) wz.push("server/project_wizard.mjs: AI work starts only from the questions / concept / method calls, and never under END NOW or WIND DOWN");
  // v2.9.0: the Method Architect route is one cancellable click, an approval belongs to its inputs, and no plan is a template
  const arch = stripJsComments(ctx.text("server/method_architect.mjs") || ""); const routes = stripJsComments(ctx.text("server/v2_routes.mjs") || ""); const step = stripJsComments(ctx.text("web/method_step.js") || "");
  const probeFn = wzFn("async function investigateMethod("); const seatOf = wzFn("function methodSeat("); const planFn = wzFn("function contractForScaffold(");
  if (!/^\{\s*refuseIfPaused\(\);/.test(probeFn) || !/signal \}\);\s*if \(r\.cancelled \|\| signal\?\.aborted\) throw/.test(probeFn) || !/\{\s*refuseIfPaused\(\);/.test(seatOf) || !/readOnly: true/.test(seatOf) || /writeTree\(|addProject\(|saveContract\(/.test(probeFn)) wz.push("server/project_wizard.mjs: investigateMethod() must be cancellable, read-only, refused under END NOW / WIND DOWN, and may write nothing");
  if (!/wizard\.investigateMethod\(\{[^}]*signal: gone\.signal \}\)/.test(routes) || (routes.match(/investigateMethod\(/g) || []).length !== 1 || !/\{ signal: ctl\.signal \}/.test(step)) wz.push("server/v2_routes.mjs + web/method_step.js: closing or cancelling step 4 must stop the investigation");
  if ((arch.match(/await put\(askModel,/g) || []).length !== 3 || /child_process|\bfetch\s*\(|node:fs|new RegExp/.test(arch)) wz.push("server/method_architect.mjs: at most three questions (propose, challenge, one repair); it touches no file, program or network and compiles no pattern");
  if (at("contractForScaffold(") < 0 || at("contractForScaffold(") > at("writeTree(") || !/method\.inputHash !== m\.inputHash\) throw/.test(planFn) || !/contractHash !== method\.contractHash\) throw/.test(planFn) || /discoverMethods\(|investigateMethod\(/.test(scaffoldFn)) wz.push("server/project_wizard.mjs: scaffold() must check the approval against the answers, the pictures and the contract before it writes");
  if (at("saveContract(project.id") < at("store.addProject(") || (wiz.match(/saveContract\(/g) || []).length !== 2) wz.push("server/project_wizard.mjs: a contract is saved only for the project that was just created");
  if (/\bconst (?:WAVES|SLICE)\b/.test(wiz) || !/waveZeroItems\(contract\)/.test(wiz) || !/status: "unresolved"/.test(arch) || !/methodId: null, candidates: \[\]/.test(arch)) wz.push("server/project_wizard.mjs + method_architect.mjs: the plan comes from the contract, and an undecided one names no method");
  if (!/insideText\(file, r\)/.test(readFn) || readFn.indexOf("insideText(file, r)") > readFn.indexOf("lstatSync(")) wz.push("server/project_wizard.mjs: readConfinedImage() must judge the path text before any file call (a //host/share path contacts that host)");
  const seatFn = wzFn("async function conceptFromSeat("); const seatRoots = /const roots = \[([^\]]*)\]/.exec(seatFn)?.[1] || "";
  if (!/^stage, .*"antigravity", "brain".*"antigravity-cli", "brain"/.test(seatRoots) || /attDir/.test(seatRoots)) wz.push("server/project_wizard.mjs: a picture named in a reply may only come from the staging folder or Antigravity's brain folders");
  if (!/t\.ok \? projectAt\(t\.path\) : null/.test(wzFn("function checkTarget(")) || at("projectAt(t.path)") < at("initGit(") || at("projectAt(t.path)") > at("store.addProject(") || at("projectAt(t.path)") < 0) wz.push("server/project_wizard.mjs: a folder that already is a project must be refused by checkTarget() and again right before addProject()");
  if (!/generateImage\(\{ optionId, prompt, signal \}\)/.test(wiz) || !/generateImageViaApi\(\{ optionId, prompt, key, signal,/.test(idx)) wz.push("server/project_wizard.mjs + server/index.mjs: Cancel must reach the image API call");
  out.push(verdict("data_safety:wizard-scaffold-confined", wz));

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
  // v2.5.0 (DAT-04): the model catalog cache stores ids / labels / timestamps only — never a resolved exePath or a credential
  {
    const mu = stripJsComments(ctx.text("server/model_updater.mjs") || "");
    const i = mu.indexOf("export function saveOverlayCache(");
    const b = i < 0 ? -1 : mu.indexOf(") {\n", i);
    const save = b < 0 ? "" : blockAfter(mu, b + 2);
    if (!save) personal.push("server/model_updater.mjs: saveOverlayCache() not found");
    else if (/exePath|binPath|\.path\b|\benv\b|apiKey|accessToken|credential|homedir/i.test(save)) personal.push("server/model_updater.mjs: models_catalog_cache.json must never store an exePath, env, home folder or credential");
  }
  // v2.5.0 (DAT-04 / PLG-02): cli_plugins_cache.json stores ids / names / versions / tiers / timestamps only
  {
    const cp = stripJsComments(ctx.text("server/cli_plugins.mjs") || "");
    const i = cp.indexOf("export function sanitizeCacheForDisk(");
    const b = i < 0 ? -1 : cp.indexOf(") {\n", i);
    const save = b < 0 ? "" : blockAfter(cp, b + 2);
    if (!save) personal.push("server/cli_plugins.mjs: sanitizeCacheForDisk() not found");
    else if (/exePath|binPath|installPath|\.path\b|\benv\b|apiKey|accessToken|token|credential|homedir/i.test(save)) personal.push("server/cli_plugins.mjs: cli_plugins_cache.json must never store an exePath, path, env, token or credential");
  }
  out.push(verdict("data_safety:no-personal-literals", personal));

  return out;
}
