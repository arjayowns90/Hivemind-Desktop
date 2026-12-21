// Proves the permanent guard suite (tests/guards/, scripts/run_guards.mjs) is not vacuous: the real repo passes, and
// injecting each banned pattern into an in-memory copy of the repo index makes exactly the matching check fail.
import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import { runAllGuards } from "../scripts/run_guards.mjs";
import os from "node:os";
import { indexRepo, REPO_ROOT } from "./guards/_scan.mjs";
import { SAFE_USER_NAMES } from "./guards/data_safety.guard.mjs";

let base;
before(() => { base = indexRepo(REPO_ROOT); });

/** Run the suite on a mutated copy of the index; returns the failing rule ids. */
async function failingAfter(mutate) {
  const files = new Map(base);
  mutate(files);
  const rep = await runAllGuards({ files });
  return rep.failures.map((f) => f.rule).sort();
}
const append = (files, rel, text) => files.set(rel, `${files.get(rel) ?? ""}\n${text}\n`);
const edit = (files, rel, from, to) => {
  const s = files.get(rel);
  assert.ok(s && s.includes(from), `${rel} must contain ${from}`);
  files.set(rel, s.replace(from, to));
};

describe("permanent guard suite", () => {
  test("the real repo passes every guard check in under 2 s", async () => {
    const rep = await runAllGuards();
    assert.deepEqual(rep.failures.map((f) => `${f.rule}: ${f.detail}`), []);
    assert.ok(rep.results.length >= 38, `expected >= 38 checks, got ${rep.results.length}`);
    assert.ok(rep.ms < 2000, `suite took ${Math.round(rep.ms)} ms`);
  });

  const cases = [
    ["gpu_surface:no-popup-hwnd", (f) => append(f, "src-tauri/src/lib.rs", "const BAD: u32 = WS_POPUP.0;")],
    ["gpu_surface:no-popup-hwnd", (f) => f.set("src-tauri/src/popup_menu.rs", "// native popup\n")],
    ["gpu_surface:no-window-region", (f) => append(f, "src-tauri/src/native_browser.rs", "fn r() { unsafe { SetWindowRgn(h, None, true) }; }")],
    ["gpu_surface:no-nc-override", (f) => append(f, "src-tauri/src/lib.rs", "fn p(m: u32) -> bool { m == WM_NCPAINT }")],
    ["gpu_surface:opaque-permanent-windows", (f) => edit(f, "src-tauri/tauri.conf.json", "\"label\": \"main\",", "\"label\": \"main\", \"transparent\": true,")],
    ["gpu_surface:opaque-permanent-windows", (f) => append(f, "src-tauri/src/lib.rs", "fn pop(app: &AppHandle) { let _ = WebviewWindowBuilder::new(app, \"popout-x\", url).additional_browser_args(webview_args()).transparent(true).build(); }")],
    ["gpu_surface:clip-styles-enforced", (f) => edit(f, "src-tauri/src/native_browser.rs", "WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0", "WS_CLIPCHILDREN.0")],
    ["gpu_surface:no-global-resource-filter", (f) => append(f, "src-tauri/src/native_browser.rs", "fn f() { let s = HSTRING::from(\"*\"); }")],
    ["gpu_surface:no-synthetic-pinch", (f) => append(f, "web/lens_zoom.js", "send(\"Input.synthesizePinchGesture\", {});")],
    // GPU-12 (v2.3): ad-block filters stay scoped, capped and non-blocking
    ["gpu_surface:adblock-filters-scoped", (f) => edit(f, "src-tauri/src/native_browser.rs", "const ADBLOCK_MAX_SCOPED_PATTERNS: usize = 250;", "const ADBLOCK_MAX_SCOPED_PATTERNS: usize = 5000;")],
    ["gpu_surface:adblock-filters-scoped", (f) => edit(f, "src-tauri/src/native_browser.rs", "out.push(format!(\"https://{host}/*\"));", "out.push(format!(\"*://{host}/*\"));")],
    ["gpu_surface:adblock-filters-scoped", (f) => edit(f, "src-tauri/src/native_browser.rs", "fn adblock_decision(rules: &AdblockRules, url: &str, page_url: &str, is_document: bool) -> bool {", "fn adblock_decision(rules: &AdblockRules, url: &str, page_url: &str, is_document: bool) -> bool {\n    let _g = STATS.lock();")],
    ["gpu_surface:adblock-filters-scoped", (f) => edit(f, "src-tauri/src/native_browser.rs", "                .try_read()", "                .read()")],
    ["gpu_surface:adblock-filters-scoped", (f) => append(f, "src-tauri/src/native_browser.rs", "fn wide(core: &ICoreWebView2) { unsafe { let _ = core.AddWebResourceRequestedFilter(&HSTRING::from(\"*://*/*\"), CTX); } }")],
    ["gpu_surface:adblock-filters-scoped", (f) => edit(f, "server/adblock_rules.mjs", "export const ADBLOCK_MAX_SCOPED_PATTERNS = 250;", "export const ADBLOCK_MAX_SCOPED_PATTERNS = 900;")],
    ["gpu_args:identical-browser-args", (f) => append(f, "src-tauri/src/lib.rs", "fn w(app: &AppHandle) { let _ = WebviewWindowBuilder::new(app, \"x\", url).title(\"x\").build(); }")],
    ["gpu_css:no-hover-layer-churn", (f) => append(f, "web/styles.css", ".top-icon:hover { will-change: transform; }")],
    ["gpu_css:browser-chrome-in-flow", (f) => edit(f, "web/styles.css", "body[data-tab=\"browser\"] .ql-host.ah-cell > .ah-panel { transition: none !important; }", "")],
    ["gpu_docs:bans-documented", (f) => edit(f, "AGENTS.md", "SetWindowRgn", "SetWindowRegion")],
    ["menus_overlays:no-native-popup-menu", (f) => append(f, "src-tauri/src/lib.rs", "fn m() { unsafe { TrackPopupMenu(menu, 0, 0, 0, 0, hwnd, None) }; }")],
    ["menus_overlays:airspace-covers-overlays", (f) => edit(f, "web/airspace.js", ".menu:not([data-overlay-mirror='1']), ", "")],
    // MNU-07 (v2.3): popovers mirror, clamp or stay in-flow — never dodge, never freeze the Browser video
    ["menus_overlays:popovers-mirror-or-inflow", (f) => append(f, "web/app.js", "function dodgeTopMenuFromBrowser(m) { m.style.left = \"0px\"; }")],
    ["menus_overlays:popovers-mirror-or-inflow", (f) => append(f, "web/context_menu.js", "export function clampAvoidRect(x, y) { return { x, y }; }")],
    ["menus_overlays:popovers-mirror-or-inflow", (f) => edit(f, "web/airspace.js", "const MENU = \".ctx-menu:not(", "const MENU = \".br-find, .composer-menu, .ctx-menu:not(")],
    ["menus_overlays:popovers-mirror-or-inflow", (f) => edit(f, "web/styles.css", ".br-find { position: relative;", ".br-find { position: absolute;")],
    ["menus_overlays:popovers-mirror-or-inflow", (f) => edit(f, "web/styles.css", ".br-drawer { position: relative; flex: 0 0 380px; width: 380px; max-width: 48%; min-width: 0; display: flex; flex-direction: column; background: var(--panel); border-left: 1px solid var(--line); overflow: hidden; transition: none; }", ".br-drawer { position: relative; flex: 0 0 380px; width: 380px; display: flex; flex-direction: column; transition: width .2s; }")],
    ["menus_overlays:popovers-mirror-or-inflow", (f) => edit(f, "web/app.js", "if (!m.hidden) mirrorTopMenu(m, layoutMenuItems());", "")],
    ["menus_overlays:popovers-mirror-or-inflow", (f) => edit(f, "web/app.js", "routeWheel: (deltaY, x, y) =>", "routeWheelOff: (deltaY, x, y) =>")],
    ["menus_overlays:toast-over-page-compact", (f) => edit(f, "web/api.js", "el.style.bottom = \"\"", "el.style.bottom = \"8px\"")],
    ["menus_overlays:no-resting-scrollbars", (f) => append(f, "web/styles.css", ".zz-probe { overflow: auto; }")],
    ["menus_overlays:no-resting-scrollbars", (f) => append(f, "web/styles.css", ".zz-probe { overflow-y: hidden; overflow-x: scroll; }")],
    ["menus_overlays:no-resting-scrollbars", (f) => edit(f, "web/styles.css", ".bz-sec[data-sec=\"finished\"] { scrollbar-width: none; }", ".bz-sec[data-sec=\"finished\"]:not(:hover) { scrollbar-width: none; }")],
    ["menus_overlays:no-resting-scrollbars", (f) => edit(f, "web/side_preview.js", "function panBy(", "function panByGone(")],
    ["menus_overlays:no-visible-drag-grips", (f) => edit(f, "web/quick_launch.js", "`<div class=\"ql-items\">", "`<span class=\"ql-grip\">⋮⋮</span><div class=\"ql-items\">")],
    ["menus_overlays:no-visible-drag-grips", (f) => edit(f, "web/index.html", "id=\"cmdDock\" data-drag-space=\"commands\"", "id=\"cmdDock\"")],
    ["menus_overlays:no-visible-drag-grips", (f) => edit(f, "web/flex_dock.js", "if (box) head.dataset.dragSpace = node.active;", "")],
    ["menus_overlays:solo-stage-no-header", (f) => edit(f, "web/styles.css", ".dock-pane[data-stage=\"solo\"] > .dock-head { display: none; }", "")],
    ["background_commands:node-spawn-hidden", (f) => f.set("server/zz_probe.mjs", "import { spawn } from \"node:child_process\";\nexport const go = () => spawn(\"git\", [\"status\"], { stdio: \"ignore\" });\n")],
    ["background_commands:powershell-hidden-args", (f) => f.set("server/zz_probe.mjs", "import { execHidden } from \"./subprocess.mjs\";\nexport const go = () => execHidden(\"powershell.exe\", [\"-Command\", \"Get-Date\"], {}, () => {});\n")],
    ["background_commands:rust-no-console", (f) => append(f, "src-tauri/src/lib.rs", "fn k() { let _ = std::process::Command::new(\"taskkill\").args([\"/F\"]).spawn(); }")],
    ["audio:event-driven-no-poll", (f) => edit(f, "src-tauri/src/audio_branding.rs", "fn OnSessionCreated(", "fn OnSessionCreated(/* poll */ ) { std::thread::sleep(d) }\n fn OnSessionCreatedOld(")],
    ["startup_updates:installer-no-recursive-delete", (f) => append(f, "src-tauri/nsis/hooks.nsh", "  RMDir /r \"$INSTDIR\"")],
    ["startup_updates:server-spawn-hidden", (f) => edit(f, "src-tauri/src/lib.rs", "const CREATE_NO_WINDOW: u32 = 0x0800_0000;", "const CREATE_NO_WINDOW: u32 = 0;")],
    ["startup_updates:reveal-gate-bounded", (f) => edit(f, "web/reveal_gate.js", "Promise.allSettled(", "Promise.all(")],
    ["settings:hw-accel-default-on", (f) => edit(f, "server/state_store.mjs", "hardwareAcceleration: true", "hardwareAcceleration: false")],
    ["settings:gpu-off-only-by-setting", (f) => append(f, "src-tauri/src/lib.rs", "const FORCE: &str = \"--disable-gpu-compositing\";")],
    ["settings:close-to-tray-default-on", (f) => edit(f, "server/state_store.mjs", "Object.freeze({ closeToTray: true,", "Object.freeze({ closeToTray: false,")],
    ["settings:close-to-tray-default-on", (f) => edit(f, "src-tauri/src/lib.rs", ".and_then(|v| v.get(\"settings\")?.get(\"closeToTray\")?.as_bool())\n        .unwrap_or(true)", ".and_then(|v| v.get(\"settings\")?.get(\"closeToTray\")?.as_bool())\n        .unwrap_or(false)")],
    ["settings:close-to-tray-default-on", (f) => append(f, "web/app.js", "const optInTray = (st) => st.closeToTray === true;")],
    ["settings:close-to-tray-default-on", (f) => append(f, "server/state_store.mjs", "export const forceTrayOff = (s) => { s.settings.closeToTray = false; };")],
    ["settings:provider-table-single-source", (f) => append(f, "web/api.js", "export const DRIFT = { codex: \"#10b981\" };")],
    ["settings:provider-table-single-source", (f) => append(f, "server/discovery.mjs", "export const DRIFT_NAMES = { claude: \"Claude Opus\" };")],
    ["settings:provider-table-single-source", (f) => edit(f, "server/index.mjs", "providerMeta: providerMetaPayload(), ", "")],
    // DAT-04: the retired personal default is assembled here so this test file never carries it either
    ["data_safety:no-personal-literals", (f) => f.set("server/zz_probe.mjs", `export const STOP = "${["09", "58"].join(":")}";\n`)],
    // probe user folders are assembled at runtime so this file never holds a literal user-profile path either
    ["data_safety:no-personal-literals", (f) => f.set("scripts/zz_probe.mjs", `export const P = ${JSON.stringify(["C:", "Users", "carolyn", "proj"].join("\\"))};\n`)],
    ["data_safety:no-personal-literals", (f) => f.set("src-tauri/src/zz_probe.rs", `const P: &str = "${["D:", "Users", "zephyrine", "data"].join("/")}";\n`)],
    ["data_safety:project-scoped-drafts", (f) => edit(f, "web/app.js", "async function loadNotes() {\n  const pid = currentProjectId();", "async function loadNotes() {\n  const pid = S.st?.activeProjectId;")],
    ["data_safety:project-scoped-drafts", (f) => edit(f, "web/app.js", "pid ? { kind } : { kind, noProject: true, projectId: \"\" }", "{ kind }")],
    ["data_safety:project-scoped-drafts", (f) => edit(f, "server/index.mjs", "cwd: noProject ? homeDir : projectCwd(url) || undefined", "cwd: projectCwd(url) || undefined")],
    // DAT-01 (v2.4.2): append-only durable compaction archives — never capped, trimmed or deleted
    ["data_safety:non-destructive-compaction", (f) => edit(f, "server/state_store.mjs", "t.compactedArchive = [...(Array.isArray(t.compactedArchive) ? t.compactedArchive : []), snap];", "t.compactedArchive = [...(Array.isArray(t.compactedArchive) ? t.compactedArchive : []), snap].slice(-2);")],
    ["data_safety:non-destructive-compaction", (f) => edit(f, "server/state_store.mjs", "        appendCompactedArchive(this.db, { threadId, compactedAt: snap.at, summary: snap.summary, messages: snap.messages });\n", "")],
    ["data_safety:non-destructive-compaction", (f) => append(f, "server/db_store.mjs", "export const pruneArchives = (db, tid) => db.prepare(\"DELETE FROM compacted_archives WHERE thread_id = ?\").run(tid);")],
    ["data_safety:non-destructive-compaction", (f) => edit(f, "server/db_store.mjs", "id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL", "id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL")],
    ["data_safety:non-destructive-compaction", (f) => edit(f, "server/state_store.mjs", "return [...legacy, ...readCompactedArchives(this.db, threadId)];", "return legacy;")],
    // DAT-03 (v2.4.2): complete manifest, plugins-v2, generous ceiling, streamed gzip, surfaced skipped attachments
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "\"rules.md\", \"mcp_servers.json\",", "\"mcp_servers.json\",")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "\"cli_watcher_state.json\", \"plugins.json\",", "\"cli_watcher_state.json\", \"plugins.json\", \"remote_devices.json\",")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "export const BACKUP_ATT_MAX_BYTES = 512 * 1024 * 1024;", "export const BACKUP_ATT_MAX_BYTES = 25 * 1024 * 1024;")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "zlib.createGzip(), cipher,", "zlib.createGunzip(), cipher,")],
    ["data_safety:backup-stores-manifest", (f) => append(f, "server/backup_sync.mjs", "export const packSync = (b) => zlib.gzipSync(b);")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "    skippedAttachments: ex.skippedAttachments,\n", "")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "pluginFiles: await listPluginFiles(dir),", "pluginFiles: [],")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "web/backup_sync_panel.js", "show(exportMsg, exportResultHtml(res, esc, outPath));", "show(exportMsg, `Backup saved to ${esc(res?.outPath)}`);")],
    // DAT-05 (v2.4.2): rules cap 32K / workers 12K, project rules first, explicit truncation markers + Settings badge
    ["data_safety:rules-priority-cap", (f) => edit(f, "server/extensions.mjs", "export const RULES_TEXT_CAP = 32_000;", "export const RULES_TEXT_CAP = 10_000;")],
    ["data_safety:rules-priority-cap", (f) => edit(f, "server/orchestrator.mjs", "export const WORKER_RULES_CHARS = 12_000;", "export const WORKER_RULES_CHARS = 4000;")],
    ["data_safety:rules-priority-cap", (f) => edit(f, "server/extensions.mjs", "RULE_SCOPE_PRIORITY = Object.freeze({ project: 0, global: 1, user: 2 });", "RULE_SCOPE_PRIORITY = Object.freeze({ global: 0, user: 1, project: 2 });")],
    ["data_safety:rules-priority-cap", (f) => edit(f, "server/orchestrator.mjs", "${workerRulesText(rules, WORKER_RULES_CHARS)}", "${clipText(rules.text, WORKER_RULES_CHARS)}")],
    ["data_safety:rules-priority-cap", (f) => edit(f, "web/settings_modal.js", " + rulesTruncatedBadgeHtml(r.active, esc);", ";")],
    // CTX-03 (v2.4.2): the Context meter honours each CLI's byte cap and flags byte-cap trims
    ["data_safety:context-meter-byte-cap", (f) => edit(f, "server/orchestrator.mjs", ", maxPromptBytes: cliPromptMaxBytes(this.contextRunHint(thread)) });", " });")],
    ["data_safety:context-meter-byte-cap", (f) => edit(f, "server/context_meter.mjs", "packHistory(all, { budgetTokens: historyBudgetTokens(lim, frameTokens), maxBytes, rendered, costsOnly: true })", "packHistory(all, { budgetTokens: historyBudgetTokens(lim, frameTokens), rendered, costsOnly: true })")],
    ["data_safety:context-meter-byte-cap", (f) => edit(f, "web/context_widget.js", "level: byteCap && level === \"ok\" ? \"warn\" : level,", "level,")],
    // DAT-06 (v2.4.2): routine SQLite saves write only the changed rows; writeFullState() only through save()
    ["data_safety:incremental-sqlite-writes", (f) => edit(f, "server/state_store.mjs", "this.saveRows({ messages: [[threadId, msg.id]], threads: [threadId] });", "this.save();")],
    ["data_safety:incremental-sqlite-writes", (f) => edit(f, "server/state_store.mjs", "if (immediate) this.saveRows(rows); else this.scheduleRows(rows);", "if (immediate) this.save(); else this.scheduleSave();")],
    ["data_safety:incremental-sqlite-writes", (f) => edit(f, "server/state_store.mjs", "    else if (this.saveDirty) this.persistDirty();\n", "\n")],
    ["data_safety:incremental-sqlite-writes", (f) => edit(f, "server/state_store.mjs", "ok = writeRowsIncremental(this.db, { messages, threads, workers, keepWorkerIds, kv });", "ok = (writeFullState(this.db, JSON.parse(JSON.stringify(this.state))), true);")],
    ["data_safety:incremental-sqlite-writes", (f) => edit(f, "server/db_store.mjs", "export function upsertWorkerRow(", "function upsertWorkerRow(")],
    // DAT-07 (v2.4.2): compact, debounced browser_data.json; download progress never written; flushed on exit; throttled events
    ["data_safety:browser-store-debounced", (f) => edit(f, "server/browser_store.mjs", "writeFileAtomic(dataPath, JSON.stringify(data));", "writeFileAtomic(dataPath, JSON.stringify(data, null, 2));")],
    ["data_safety:browser-store-debounced", (f) => edit(f, "server/browser_store.mjs", "      scheduleSave(); // a page load's title + loaded visits coalesce into one write", "      save();")],
    ["data_safety:browser-store-debounced", (f) => edit(f, "server/browser_store.mjs", "if (idx < 0 || (state !== prevState && DOWNLOAD_PERSIST_STATES.includes(state))) save();", "save();")],
    ["data_safety:browser-store-debounced", (f) => edit(f, "server/index.mjs", "        try { browserStore.flush(); } catch { /* best effort (DAT-07): pending debounced browser_data.json write */ }\n        return send(res, 200, { ok: true, flushed: true });", "        return send(res, 200, { ok: true, flushed: true });")],
    ["data_safety:browser-store-debounced", (f) => edit(f, "web/browser_data.js", "if (!isPrivate && shouldPersistDownload(row.state)) {", "if (!isPrivate) {")],
    ["data_safety:browser-store-debounced", (f) => edit(f, "src-tauri/src/native_browser.rs", "        if !download_progress_due(last_progress.get(), now) {", "        if false {")],
    // DAT-08 (v2.4.2): compact /api/state for the open threads + stale-response sequence guard
    ["data_safety:compact-state-sequence-guard", (f) => edit(f, "web/app.js", "  if (!stateRefreshSeq.accept(reqSeq)) return; // an older, slower snapshot never overwrites a newer one already applied\n", "")],
    ["data_safety:compact-state-sequence-guard", (f) => edit(f, "web/app.js", "await api(compactStateUrl(openThreadIds()))", "await api(\"/api/state\")")],
    ["data_safety:compact-state-sequence-guard", (f) => edit(f, "web/state_refresh.js", "if (!Number.isInteger(seq) || seq <= applied) return false;", "if (!Number.isInteger(seq)) return false;")],
    ["data_safety:compact-state-sequence-guard", (f) => edit(f, "web/app.js", "  if (S.threadId && !threadMessagesLoaded(S.threadId)) {", "  if (false) {")],
    ["data_safety:compact-state-sequence-guard", (f) => edit(f, "server/index.mjs", "compact ? store.compactSnapshot({ threadIds: openIds }) : store.snapshot()", "store.snapshot()")],
    ["data_safety:compact-state-sequence-guard", (f) => edit(f, "web/app.js", "  loadWorker: (id) => api(`/api/workers/${encodeURIComponent(id)}`).then((r) => r?.worker || null), // v2.4.2 DAT-08: full bee output on demand\n", "")],
    // DAT-03 (v2.4.3 extension): machine-local config + hygiene trash never exported; quarantine reconciled before export
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "\"browser_vault.bin\", MACHINE_LOCAL_FILE]);", "\"browser_vault.bin\"]);")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "export const BACKUP_DISPOSABLE = Object.freeze([HYGIENE_TRASH_DIR, HYGIENE_STATE_FILE]);", "export const BACKUP_DISPOSABLE = Object.freeze([HYGIENE_STATE_FILE]);")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "    const rec = await reconcileQuarantineForBackup(assertLocalPath(opts.dataDir, \"dataDir\"), { collectRefs: opts.collectAttachmentRefs });\n", "    const rec = { restored: 0 };\n")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "    if (NEVER_EXPORTED.has(name)) continue; // machine-local config + hygiene ledger / trash never travel\n", "")],
    // DAT-09 (v2.4.3): deny-list first, 3 anchored grammars, 2 validated pools, writer cap, exact-name legacy profile
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "export const DB_POOL_GRAMMAR = Object.freeze([/^hivemind\\.db\\.[\\w.-]+\\.bak$/, /^hivemind\\.db\\.bak-[\\w.-]+$/]);", "export const DB_POOL_GRAMMAR = Object.freeze([/hivemind\\.db.*/]);")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "  if (isDeniedBackupName(n)) return null;\n  if (DB_POOL_GRAMMAR.some", "  if (DB_POOL_GRAMMAR.some")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "/pre-v2-backup/i, /\\.corrupt/i,", "/\\.corrupt/i,")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "-journal`, LAST_GOOD_DB_NAME,", "-journal`,")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "export const BACKUP_KEEP_MIN_VALID = 3;", "export const BACKUP_KEEP_MIN_VALID = 1;")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "export const BACKUP_KEEP_YOUNGER_MS = 14 * DAY;", "export const BACKUP_KEEP_YOUNGER_MS = 2 * DAY;")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "        if (u.valid) { validCount++; keep.add(u.name);", "        if (true) { validCount++; keep.add(u.name);")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "    if (!(await realInside(path.join(dataDir, name), dataDir))) {", "    if (false) {")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "  for (const name of [unit.name, ...(unit.sidecars || [])]) {", "  for (const name of [unit.name]) {")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "    if (!force && !readHygieneState(dataDir).autoCleanBackups) return { ok: true, skipped: \"initial-cleanup-gate\" };\n", "")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/state_store.mjs", "              void enforceBackupRetention(this.dataDir); // DAT-09 writer-side cap (honours the initial cleanup gate)\n", "")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "    if (!validateDbBackup(tmp)) throw new Error(\"the new last-good snapshot failed quick_check\");\n", "")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "if (name !== \"browser-profile\" || !st", "if (!name.startsWith(\"browser-profile\") || !st")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "if (cats.includes(\"legacy_browser_profile\") && body?.confirm !== true) throw", "if (false) throw")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/storage_hygiene.mjs", "timer = setTimeout(tick, Math.max(1000, ms)); timer.unref?.(); };", "timer = setTimeout(tick, Math.max(1000, ms)); };")],
    ["data_safety:bounded-backup-hygiene", (f) => edit(f, "server/index.mjs", "    hygiene.stop(); // v2.4.3: storage hygiene never runs on shutdown (DAT-02)\n", "")],
    // DAT-10 (v2.4.3): boot gate, fail-closed raw archive scan, tripwire, 30-day self-healing quarantine, no client paths
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "      try { parsed = JSON.parse(String(r.payload)); } catch { throw new Error(", "      try { parsed = JSON.parse(String(r.payload)); } catch { parsed = []; void (")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "      await scanCompactedArchivesRaw(db, refs, tick);", "      for (const a of readCompactedArchives(db)) addRefs(refs, JSON.stringify(a));")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "export const ORPHAN_TRIPWIRE_RATIO = 0.5;", "export const ORPHAN_TRIPWIRE_RATIO = 0.95;")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "export const QUARANTINE_TTL_MS = 30 * DAY;", "export const QUARANTINE_TTL_MS = 1 * DAY;")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "await fsp.mkdir(runDir, { recursive: true }); await fsp.rename(fp, path.join(runDir, name));", "await fsp.unlink(fp);")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "      if (refs.has(name)) { out.skipped.push({ name, reason: \"referenced\" }); continue; }\n", "")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "          if (refs.has(q.name)) {", "          if (false) {")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "if (store && (!prov || prov.gcAllowed !== true))", "if (false)")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/state_store.mjs", "    this.bootProvenance = bootProvenanceOf(loaded.status, { storage: this.storage }); // v2.4.3 DAT-10: before defaults / repairs\n", "")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/index.mjs", "if (!ast && await hygiene.healAttachment(am[1]).catch(() => false))", "if (false)")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "setState({ autoCleanAttachments: false, notice: { kind: \"self-heal\"", "setState({ notice: { kind: \"self-heal\"")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/index.mjs", "hygiene.clean({ planId: body?.planId, categories: body?.categories, action: body?.action, confirm: body?.confirm === true })", "hygiene.clean(body)")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/storage_hygiene.mjs", "  autoCleanAttachments: false, // v2.4.3: opt-in", "  autoCleanAttachments: true, // v2.4.3: opt-in")],
    ["data_safety:attachment-gc-safe", (f) => edit(f, "server/chat_import.mjs", "try { const t = new Date(); fs.utimesSync(full, t, t); } catch", "try { void full; } catch")],
    // SET-06 (v2.4.3): machine-local models folder, strict validation, 409 busy lock, verified move, no silent C: fallback
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice_models.mjs", "  if (isUncLike(s)) throw bad(", "  if (false) throw bad(")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice_models.mjs", "    if (lst.isSymbolicLink()) throw bad(", "    if (false) throw bad(")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice_models.mjs", "  if (dataDir && sameOrInside(abs, dataDir)) throw bad(", "  if (false) throw bad(")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice_models.mjs", "    assertUsable(); // v2.4.3 (SET-06): a missing / unwritable custom folder BLOCKS downloads - never a silent C: fallback\n", "")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/index.mjs", "    if (voiceModels.busy() || voice.sherpaBusy()) throw mdErr(\"Wait for the running voice model download or offline voice call to finish, then try again\");\n    modelsDirSwitching = true;", "    modelsDirSwitching = true;")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/index.mjs", "      await sherpa.stop();\n", "")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/index.mjs", "runtimeDir: () => path.join(resolveModelsDir(), \"runtime\")", "runtimeDir: () => path.join(voiceModelsDir, \"runtime\")")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice.mjs", "const r = await trackSherpa(() => sherpa.tts(setup, text, { speed: 1 }));", "const r = await sherpa.tts(setup, text, { speed: 1 });")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice_models.mjs", "    if (!MODEL_SUBFOLDERS.includes(id)) continue; // only known owned catalog subfolders, never unrelated files\n", "")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/voice_models.mjs", "    await commit(); // machine_local.json is durable BEFORE anything is removed from the old folder\n", "")],
    ["settings:voice-models-dir-safe", (f) => edit(f, "server/backup_sync.mjs", "\"browser_vault.bin\", MACHINE_LOCAL_FILE]);", "\"browser_vault.bin\"]);")],
    ["workers:router-order-only", (f) => edit(f, "server/router.mjs", "  return (p.prio || \"normal\") === \"save\" ? 2 : 0;", "  if ((p.prio || \"normal\") === \"normal\" && p.weeklyDelta > 0) return 1;\n  return (p.prio || \"normal\") === \"save\" ? 2 : 0;")],
    ["workers:router-order-only", (f) => edit(f, "server/router.mjs", "    const capable = workers.filter((p) => (p.capabilities || []).includes(taskType));\n", "    const capable = workers.filter((p) => (p.capabilities || []).includes(taskType));\n    const local = pickFrom(state, capable.filter((p) => p.tier === \"local\"), \"worker\", `${taskType} -> local first`, o);\n    if (local) return local;\n")],
    ["workers:router-order-only", (f) => edit(f, "server/router.mjs", "if (group < 2 && claudeFull && isConsumerClaude(p, state) && role === \"worker\") group = 1.5;", "")],
    ["workers:plan-run-gated", (f) => edit(f, "server/orchestrator.mjs", "    const card = this.pendingCard(threadId);\n    if (card) {\n      if (run.status", "    const card = null;\n    if (card) {\n      if (run.status")],
    ["workers:plan-run-gated", (f) => edit(f, "server/orchestrator.mjs", "if (this.quotaPaused.has(threadId)) { if (run.status", "if (false) { if (run.status")],
    ["workers:plan-run-gated", (f) => edit(f, "server/orchestrator.mjs", "this.drainQueue(threadId); this.planTurnExit(threadId, exit); }\n  }\n\n  /** v1.2.15: a running turn", "this.drainQueue(threadId); }\n  }\n\n  /** v1.2.15: a running turn")],
    ["workers:plan-run-gated", (f) => edit(f, "server/state_store.mjs", "threads: this.state.threads, boot: true });", "threads: this.state.threads });")],
    ["workers:plan-run-gated", (f) => edit(f, "server/index.mjs", "const run = proj ? startPlanRun({", "orchestrator.submitMessage(savedThread?.id, { text: \"Start the next open wave\" });\n    const run = proj ? startPlanRun({")],
    ["workers:design-rules-injected", (f) => edit(f, "server/orchestrator.mjs", "import { resolveDesignRulesForTask, checkFixGuardGate } from \"./design_rules.mjs\";", "import { checkFixGuardGate } from \"./design_rules.mjs\";")],
    // BRW-02..04 (v2.3): fail-closed private tabs, ONE native browser engine, token-scoped + approval-gated agent browsing
    ["browser_privacy:private-tabs-fail-closed", (f) => edit(f, "web/browser_panel.js", "if (req?.private === true) throw new Error(\"agent browsing never uses private tabs\");", "")],
    ["browser_privacy:private-tabs-fail-closed", (f) => edit(f, "web/browser_panel.js", "if (usesNative()) return nativeLoad(url);", "if (usesNative() && await nativeLoad(url)) return true;\n    return pictureLoad(url);")],
    ["browser_privacy:private-tabs-fail-closed", (f) => edit(f, "src-tauri/src/native_browser.rs", "private tabs are never available to agents", "private tab")],
    ["browser_privacy:single-browser-engine", (f) => append(f, "server/browser_engine.mjs", "import { spawn } from \"node:child_process\";\nexport const launch = (exe) => spawn(exe, [\"--headless=new\", \"--remote-debugging-port=0\"], { windowsHide: true });")],
    ["browser_privacy:single-browser-engine", (f) => append(f, "web/browser_panel.js", "async function pictureLoad(url) { return api(\"/api/browser/navigate\", { url }); }")],
    ["browser_privacy:single-browser-engine", (f) => edit(f, "server/index.mjs", "const snap = await agentBrowser.openAndSnapshot(url, { threadId });", "const snap = await hiddenChrome.navigate(url);")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/index.mjs", " || (isScopedBrowserPath(p) && !agentRec)", "")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/agent_browser.mjs", "if (action !== \"wait\" && !isOriginApproved(scope, origin) && !storedAllows(\"origin\", origin)) {", "if (false) {")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/agent_browser.mjs", "    if (res?.needsApproval) {", "    if (false) {")],
    // v2.4.4 approval scopes: password / purchase can never ride on allowAll* or a remembered scope
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/agent_browser.mjs", "const storedAllows = (kind, origin) => !ONCE_ONLY_APPROVAL_KINDS.includes(kind) && policyAllows(", "const storedAllows = (kind, origin) => policyAllows(")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/browser_approvals.mjs", "  if (ONCE_ONLY_APPROVAL_KINDS.includes(kind)) return false;\n  const p = normalizeBrowserApprovals(policy);", "  const p = normalizeBrowserApprovals(policy);\n  if (p.allowAllOrigins && p.allowAllDownloads) return true;")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/browser_approvals.mjs", "&& !PERSISTABLE_APPROVAL_KINDS.includes(k)) {", "&& k === \"never\") {")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/browser_approvals.mjs", "  if (!PERSISTABLE_APPROVAL_KINDS.includes(kind)) return null;\n", "")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/agent_browser.mjs", "if (allowed && d !== \"allow_once\" && !ONCE_ONLY_APPROVAL_KINDS.includes(kind)) {", "if (allowed) {")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "web/app.js", "  password: [[\"allow_once\", \"Allow once\", true], [\"deny\", \"Deny\"]],", "  password: [[\"allow_once\", \"Allow once\", true], [\"allow_always\", \"Allow always\"], [\"deny\", \"Deny\"]],")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/index.mjs", "reset ? agentBrowser.forgetApprovals() :", "reset ? 0 :")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/runners.mjs", "    cleanupPrompt(); browser.revoke();\n    const r = parserKind", "    cleanupPrompt();\n    const r = parserKind")],
    ["browser_privacy:agent-browser-gated", (f) => append(f, "server/agent_browser.mjs", "export const leak = () => process.env.HIVEMIND_ACCESS_TOKEN;")],
    // BG-05 (v2.4): CLI auto-update stays opt-in, gated, allowlisted and hidden
    ["background_commands:cli-update-gated", (f) => edit(f, "server/cli_watcher.mjs", "now = Date.now, autoUpdateEnabled = false } = {}) {", "now = Date.now, autoUpdateEnabled = true } = {}) {")],
    ["background_commands:cli-update-gated", (f) => edit(f, "server/cli_watcher.mjs", "r = await runImpl(\"npm\", [\"install\", \"-g\", `${pkg}@latest`], { timeout: UPDATE_TIMEOUT_MS });", "r = await runImpl(\"npm\", [\"install\", \"-g\", `${pkg}@latest`], { timeout: UPDATE_TIMEOUT_MS, shell: true });")],
    ["background_commands:cli-update-gated", (f) => edit(f, "server/cli_watcher.mjs", "if (!autoUpdate || autoRunning) return { ran: false, updated: [] };", "if (autoRunning) return { ran: false, updated: [] };")],
    ["background_commands:cli-update-gated", (f) => edit(f, "server/cli_watcher.mjs", "    autoTimer.unref?.();", "")],
    ["background_commands:cli-update-gated", (f) => edit(f, "server/v2_routes.mjs", "cliLoaded.stopAutoUpdateTimer();", "void 0;")],
    // WRK-14..WRK-16 (v2.4): one workflow engine, gated /batch fan-out, allowlisted one-click previews
    ["workers:workflows-one-engine", (f) => edit(f, "server/workflows.mjs", "await submitMessage(tid, { text, prompt: text,", "await Promise.resolve({ text, prompt: text,")],
    ["workers:workflows-one-engine", (f) => append(f, "server/workflows.mjs", "export const tick = () => setInterval(() => {}, 15_000);")],
    ["workers:workflows-one-engine", (f) => edit(f, "server/scheduler.mjs", "await runWorkflow(t.workflowId,", "await Promise.resolve(t.workflowId,")],
    ["workers:workflows-one-engine", (f) => edit(f, "server/index.mjs", "runWorkflow: (workflowId, opts) => v2.runWorkflow(workflowId, opts),", "")],
    ["workers:batch-preview-gated", (f) => edit(f, "server/orchestrator.mjs", "(options.batchApproved === true && this.mode(threadId) !== \"readonly\")", "(options.batchApproved !== false)")],
    ["workers:batch-preview-gated", (f) => edit(f, "web/app.js", "if (isBatchCommand(text) && !batchOk && !composerMenu.relay.draft) { await openBatchPreview(text); return; }", "")],
    ["workers:batch-preview-gated", (f) => edit(f, "server/v2_routes.mjs", "preview: true, executed: false,", "preview: true, executed: true,")],
    ["workers:preview-allowlisted", (f) => edit(f, "server/worktree_preview.mjs", "if (validatePreviewCommand(\"npm\", args) === null) return", "return")],
    ["workers:preview-allowlisted", (f) => edit(f, "server/v2_routes.mjs", "      const cmdError = wp.validatePreviewCommand(cmd, args);\n      if (cmdError) throw httpError(400, cmdError);\n", "")],
    // RMT-01..RMT-02 (v2.4): remote tickets mirror the exact desktop card; Web Push opt-in and honest
    ["remote_companion:approvals-bound-to-cards", (f) => edit(f, "server/orchestrator.mjs", "this.notifyPermission({ type: \"offered\",", "void ({ type: \"offered\",")],
    ["remote_companion:approvals-bound-to-cards", (f) => edit(f, "server/v2_routes.mjs", "        onStop: (a) => stopBee(a),\n", "")],
    ["remote_companion:approvals-bound-to-cards", (f) => edit(f, "server/v2_routes.mjs", "const c = r.approvals.consume(ticket.id, link.spec);", "const c = { ok: true };")],
    ["remote_companion:approvals-bound-to-cards", (f) => edit(f, "server/remote_gateway.mjs", "export const REMOTE_ROUTE_ALLOWLIST = Object.freeze([", "export const REMOTE_ROUTE_ALLOWLIST = Object.freeze([\n  Object.freeze({ method: \"POST\", pattern: \"/remote/exec\" }),")],
    ["remote_companion:web-push-opt-in", (f) => edit(f, "server/v2_routes.mjs", "const cfg = { enabled: false, vapidPublicKey: null,", "const cfg = { enabled: true, vapidPublicKey: null,")],
    ["remote_companion:web-push-opt-in", (f) => edit(f, "server/v2_routes.mjs", "      enabled: cfg.enabled, hasKeys, vapidPublicKey:", "      enabled: cfg.enabled, hasKeys, vapidPrivateKeyPem: cfg.vapidPrivateKeyPem, vapidPublicKey:")],
    ["remote_companion:web-push-opt-in", (f) => edit(f, "server/v2_routes.mjs", "{ encoding: \"utf8\", mode: 0o600 }", "{ encoding: \"utf8\" }")],
    ["remote_companion:web-push-opt-in", (f) => edit(f, "web/v2_options_panel.js", "<input type=\"checkbox\" data-v2o-push-toggle>", "<input type=\"checkbox\" data-v2o-push-toggle checked>")],
    ["remote_companion:web-push-opt-in", (f) => append(f, "web/remote_companion.js", "navigator.serviceWorker.register(\"sw.js\");")],
    // RMT-03 (v2.4 Wave C2): opt-in peer sync — off by default, 3 allowlisted routes, constant-time invite, hashed tokens
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "  Object.freeze({ method: \"POST\", path: \"/peer/push\" }),\n", "  Object.freeze({ method: \"POST\", path: \"/peer/push\" }),\n  Object.freeze({ method: \"GET\", path: \"/peer/vault\" }),\n")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "const host = lan === true ? \"0.0.0.0\" : \"127.0.0.1\";", "const host = \"0.0.0.0\";")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "export const PEER_PUSH_MAX_BYTES = PEER_TRANSFER_MAX_BYTES;", "export const PEER_PUSH_MAX_BYTES = 64 * 1024 * 1024;")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "      srv.closeAllConnections?.();\n", "")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "  return timingSafeEqual(a, b);", "  return a.equals(b);")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "    if (!peer) return sendPeerJson(res, 401, { error: \"unauthorized\" });", "")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "import http from \"node:http\";", "import http from \"node:http\";\nimport { execHidden } from \"./subprocess.mjs\";")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/v2_routes.mjs", "  let peerServer = null;", "  let peerServer = null;\n  peers().then((pc) => pc.m.createPeerSyncServer({ state: pc.sync }).start({}));")],
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "web/v2_options_panel.js", "<input type=\"checkbox\" data-v2o-peer-lan>", "<input type=\"checkbox\" data-v2o-peer-lan checked>")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/app.js", "head.setAudio(level);", "head.setAudio(st === \"speaking\" ? 0.78 : 0);")],
    ["audio:output-level-tap-only", (f) => append(f, "web/voice_level.js", "export const beep = (c) => c.createOscillator();")],
    // AUD-07 (v2.4.1): standalone mixer .ico, IAudioSessionEvents re-brand watches, two silent never-started anchors
    ["audio:mixer-icon-and-anchors", (f) => edit(f, "src-tauri/src/audio_branding.rs", "Worker::spawn(mixer_icon_path(crate::data_dir().as_deref(), &exe))", "Worker::spawn(icon_path_for(&exe))")],
    ["audio:mixer-icon-and-anchors", (f) => append(f, "src-tauri/src/audio_branding.rs", "fn play(c: &IAudioClient) { let _ = unsafe { c.Start() }; }")],
    ["audio:mixer-icon-and-anchors", (f) => edit(f, "src-tauri/src/audio_branding.rs", "fn OnDisplayNameChanged(&self, _name: &PCWSTR, _ctx: *const GUID) -> WinResult<()> {\n            let _ = self.tx.send(Msg::Rebrand(SendSession(self.session.0.clone())));", "fn OnDisplayNameChanged(&self, _name: &PCWSTR, _ctx: *const GUID) -> WinResult<()> {")],
    ["audio:mixer-icon-and-anchors", (f) => edit(f, "src-tauri/src/audio_branding.rs", "                    CoTaskMemFree(Some(format as *const _));\n", "")],
    ["audio:mixer-icon-and-anchors", (f) => edit(f, "src-tauri/src/audio_branding.rs", "let _ = unsafe { session.UnregisterAudioSessionNotification(events) };", "let _ = (session, events);")],
    ["audio:mixer-icon-and-anchors", (f) => edit(f, "src-tauri/src/audio_branding.rs", "let init = client.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, format, Some(&guid));", "let init = client.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, format, None);")],
    ["audio:event-driven-no-poll", (f) => append(f, "src-tauri/src/audio_branding.rs", "fn scan(d: &IMMDeviceEnumerator) { let _ = unsafe { d.GetDefaultAudioEndpoint(eRender, eConsole) }; }")],
    ["audio:callbacks-only-post", (f) => edit(f, "src-tauri/src/audio_branding.rs", "fn OnIconPathChanged(&self, _icon: &PCWSTR, _ctx: *const GUID) -> WinResult<()> {", "fn OnIconPathChanged(&self, _icon: &PCWSTR, _ctx: *const GUID) -> WinResult<()> {\n            apply_brand(&self.session.0, SessionKind::Main, \"\", &HSTRING::new());")],
    // WRK-17 (v2.4.1): agy stream-json stdin + 256 KB cap, warm Queen sessions, static sections trimmed before recent turns
    ["workers:agy-stream-json-and-warm-session", (f) => edit(f, "server/runners.mjs", "\"--input-format\", \"stream-json\", \"--output-format\"", "\"--input-format\", \"text\", \"--output-format\"")],
    ["workers:agy-stream-json-and-warm-session", (f) => edit(f, "server/runners.mjs", " stdinText = agyStdinLine(text);", "")],
    ["workers:agy-stream-json-and-warm-session", (f) => edit(f, "server/context_meter.mjs", "agy: 256 * 1024,", "agy: 48 * 1024,")],
    ["workers:agy-stream-json-and-warm-session", (f) => edit(f, "server/orchestrator.mjs", "tierInfo = preferWarmQueenTier(tierInfo, {", "tierInfo = ({ ...tierInfo, unused: {")],
    ["workers:agy-stream-json-and-warm-session", (f) => edit(f, "server/orchestrator.mjs", "if (warm(fastProviderId, fastRunner) || !warm(deepProviderId, deepRunner)) return tier;", "return tier;")],
    ["workers:agy-stream-json-and-warm-session", (f) => edit(f, "server/orchestrator.mjs", "      lines.splice(cut.start, cut.count, ...cut.stub);\n", "")],
    // BRW-05 / BRW-06 (v2.4.1): Watch Agent switches tabs only on a click; clean Chromium UA + scoped browser-nag CSS
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "web/browser_panel.js", "    if (action === \"navigate\") opened(res, req.url);", "    if (action === \"navigate\") { opened(res, req.url); activateTab(tabId); }")],
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "web/app.js", "on(\"agent_browser_active\", (d) => { if (S.watchAgent.apply(d)) renderWatchAgent(); });", "on(\"agent_browser_active\", (d) => { if (S.watchAgent.apply(d)) watchAgentTab(d.tabId); });")],
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "server/agent_browser.mjs", "    endActive(keyOf(gone));\n", "")],
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "server/index.mjs", "for (const live of agentBrowser.listActive()) res.write(sseFrame(\"agent_browser_active\", live));", "")],
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "web/styles.css", ".watch-agent-row { display: flex;", ".watch-agent-row { position: absolute; display: flex;")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "                apply_clean_user_agent(&core);\n", "")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "const EDGE_TOKENS: [&str; 4] = [\"Edg/\", \"EdgA/\", \"EdgW/\", \"EdgiOS/\"];", "const EDGE_TOKENS: [&str; 1] = [\"Edg/\"];")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "builder = builder.user_agent(ua);", "let _ = ua;")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "iframe[name=\"callout\"][src*=\"ogs.google.com/widget/callout\"], ", "")],
    // BRW-07 (v2.4.2): per-bee agent tabs, per-tab lock, aligned timeout, release on exit (Watch Agent friendly)
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "server/orchestrator.mjs", "...(workerId ? { browserTabKey: `bee:${workerId}` } : {}),", "")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "server/agent_browser.mjs", "const call = () => withTabLock(pg.tabId, () => { pg.used = true; return request(", "const call = () => ((() => { pg.used = true; return request(")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "server/agent_browser.mjs", "export const DEFAULT_REQUEST_TIMEOUT_MS = 35_000;", "export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "server/agent_browser.mjs", "const tabId = chatTabId(threadId);", "const tabId = CHAT_AGENT_TAB;")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "server/agent_browser.mjs", "    releaseTab(gone);\n", "")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "web/browser_tabs.js", "return id === s.activeId || t.pinned || t.playingAudio || watchedIds.has(id) ? \"keep\" : \"close\";", "return \"close\";")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "web/browser_panel.js", "    if (T.isAgentTabId(t.id)) watchedAgentIds.add(t.id);", "")],
    ["browser_privacy:agent-tabs-per-bee", (f) => edit(f, "web/app.js", "on(\"agent_tab_release\", (d) => { try { browserPanel.releaseAgentTab(d?.tabId); }", "on(\"agent_tab_release_off\", (d) => { try { browserPanel.releaseAgentTab(d?.tabId); }")],
    // AUD-08 (v2.4.2): same-device anchor recovery (capped, backed off, unit-tested)
    ["audio:anchor-same-device-recovery", (f) => edit(f, "src-tauri/src/audio_branding.rs", "Msg::Forget(key) => brander.forget_and_recover(&key),", "Msg::Forget(key) => { brander.forget(&key); }")],
    ["audio:anchor-same-device-recovery", (f) => edit(f, "src-tauri/src/audio_branding.rs", "            match self.anchor_recovery.plan(&id, self.anchors.len(), now_ms) {", "            if !id.is_empty() && id == self.anchor_device && self.anchors.len() == ANCHOR_KINDS.len() {\n                return;\n            }\n            match self.anchor_recovery.plan(&id, self.anchors.len(), now_ms) {")],
    ["audio:anchor-same-device-recovery", (f) => edit(f, "src-tauri/src/audio_branding.rs", "        if attempts >= ANCHOR_REOPEN_MAX_ATTEMPTS {\n            return AnchorStep::GiveUp;", "        if attempts >= u32::MAX {\n            return AnchorStep::Keep;")],
    ["audio:anchor-same-device-recovery", (f) => edit(f, "src-tauri/src/audio_branding.rs", "fn same_device_anchor_reopens_after_disconnect_with_backoff_and_cap(", "fn anchor_policy(")],
    // AUD-06 (v2.4.2 M12): Stop schedules the idle AudioContext suspend
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice_level.js", "      wordAt = -Infinity;\n      scheduleIdleSuspend();\n", "      wordAt = -Infinity;\n")],
    // AUD-06 (v2.4.3): transactional tapElement, suspend-in-flight awaited, negative no-gesture cache, concurrent prepare
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice_level.js", "        an = makeAnalyser(c); // v2.4.3", "        an = null; // v2.4.3")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice_level.js", "          src.connect(c.destination);\n          const off", "          void c;\n          const off")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice_level.js", "          if (suspendPromise) await suspendPromise;\n", "")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice_level.js", "          if (noGestureVerdict) return false;\n", "")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice_level.js", "    gestureTarget?.addEventListener?.(\"pointerdown\", clearNoGesture, { capture: true, passive: true });\n", "")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice.js", "    if (engine !== \"windows\") outLevel.prepare();\n    // v2.4.3: one failed", "    // v2.4.3: one failed")],
    ["audio:output-level-tap-only", (f) => edit(f, "web/voice.js", "const live = untap && !untap.broken && outLevel.isRunning() ? untap : null;", "const live = untap;")],
    // AUD-09 (v2.4.3): Edge Online completeness, one server retry budget, cancellation
    ["audio:edge-tts-complete", (f) => edit(f, "server/edge_tts.mjs", "ws.onclose = () => enqueue(() => { if (!sawTurnEnd)", "ws.onclose = () => finish(chunks.length ? null : new Error(\"closed\")); void (() => { if (!sawTurnEnd)")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/edge_tts.mjs", "      sawTurnEnd = true;\n", "")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/edge_tts.mjs", "      if (!audioBytes) {", "      if (false) {")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/edge_tts.mjs", "    signal?.addEventListener?.(\"abort\", onAbort, { once: true });\n", "")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/edge_tts.mjs", "      armIdle();\n      const d = ev?.data;", "      const d = ev?.data;")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/voice.mjs", "export const EDGE_MAX_ATTEMPTS = 2;", "export const EDGE_MAX_ATTEMPTS = 4;")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/voice.mjs", "        if (signal?.aborted || e?.aborted) throw abortedError();\n", "")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/index.mjs", "res.on(\"close\", () => { if (!res.writableFinished) ttsAbort.abort(); });", "req.on(\"close\", () => ttsAbort.abort());")],
    ["audio:edge-tts-complete", (f) => edit(f, "server/index.mjs", "r = await voice.tts(body, { signal: ttsAbort.signal });", "r = await voice.tts(body);")],
    ["audio:edge-tts-complete", (f) => edit(f, "web/voice_engines.js", "export const TTS_SWITCH_AFTER_FAILURES = 2;", "export const TTS_SWITCH_AFTER_FAILURES = 1;")],
    ["audio:edge-tts-complete", (f) => edit(f, "web/voice.js", "fetch(\"/api/voice/tts\", { method: \"POST\", signal,", "fetch(\"/api/voice/tts\", { method: \"POST\",")],
    // AUD-10 (v2.4.3): Windows speechSynthesis chunks, generation-aware interrupted, non-replaying watchdog
    ["audio:windows-speech-robust", (f) => edit(f, "web/voice_engines.js", "export const WINDOWS_CHUNK_MAX = 160;", "export const WINDOWS_CHUNK_MAX = 400;")],
    ["audio:windows-speech-robust", (f) => edit(f, "web/voice_engines.js", "          if (!isCurrent(gen)) { done(null, { stopped: true }); return; } // intentional Stop / switch: success\n", "")],
    ["audio:windows-speech-robust", (f) => edit(f, "web/voice_engines.js", "if (e?.retryable && !e.started && attempt === 0) continue;", "if (e?.retryable) continue;")],
    ["audio:windows-speech-robust", (f) => edit(f, "web/voice_engines.js", "          else resolve({ watchdog: phase, started });", "          else { getSynth()?.pause(); getSynth()?.resume(); }")],
    ["audio:windows-speech-robust", (f) => edit(f, "web/voice_engines.js", "        await settle();\n", "")],
    ["audio:windows-speech-robust", (f) => edit(f, "web/voice.js", "    return winSpeaker.speak(text, speakGen);", "    return new Promise((resolve, reject) => { const u = new SpeechSynthesisUtterance(text); u.onend = () => resolve(); u.onerror = (e) => (e.error === \"interrupted\" || e.error === \"canceled\" ? resolve() : reject(new Error(e.error))); window.speechSynthesis.speak(u); });")],
    // WRK-12 (v2.4.2 M7 / M8): no burned pass behind an unrelated turn; denial never wedges "waiting"
    ["workers:plan-run-gated", (f) => edit(f, "server/orchestrator.mjs", "const armed = { ...base, attemptsOnWave: 0 };", "const armed = { ...base };")],
    ["workers:plan-run-gated", (f) => edit(f, "server/orchestrator.mjs", "if (firstPass) patch = { attemptsOnWave: 1, zeroProgressPasses: 0 };", "if (false) patch = {};")],
    ["workers:plan-run-gated", (f) => edit(f, "server/orchestrator.mjs", "const planRun = this.reconcilePlanRunAfterDenial(threadId, perm.kind);", "const planRun = null;")],
    // CTX-01 (v2.4.2 M9): the capability picker never re-routes into the focused thread
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "const sent = await api(`/api/threads/${origThreadId}/message`, { ...p.payload, capabilityChoice });", "const sent = await api(`/api/threads/${S.threadId}/message`, { ...p.payload, capabilityChoice });")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "openCapPicker({ threadId: sendThreadId,", "openCapPicker({ threadId: S.threadId,")],
    // V2M-01..V2M-07 (v2.4.2 Wave 4): v2 module hardening — peer sync, plugins, sandbox, CLI updates, remote approvals, accounts, chat import
    ["v2_modules:peer-sync-transfer-safe", (f) => edit(f, "server/peer_collab.mjs", "export const PEER_TRANSFER_MAX_BYTES = 2 * 1024 * 1024;", "export const PEER_TRANSFER_MAX_BYTES = 512 * 1024;")],
    ["v2_modules:peer-sync-transfer-safe", (f) => edit(f, "server/peer_collab.mjs", "  if (!Array.isArray(pulled.items)) return fail(Object.assign(new Error(\"peer snapshot had no items array\"), { status: 502 }));\n", "")],
    ["v2_modules:peer-sync-transfer-safe", (f) => edit(f, "server/peer_collab.mjs", "  if (!json || typeof json !== \"object\" || Array.isArray(json)) throw Object.assign(new Error(\"peer reply was not valid JSON\"), { status: 502 });\n  return json;", "  return json || {};")],
    ["v2_modules:peer-sync-transfer-safe", (f) => edit(f, "server/peer_collab.mjs", "    if (pendingStart) return pendingStart;\n", "")],
    ["v2_modules:peer-sync-transfer-safe", (f) => edit(f, "server/peer_collab.mjs", "    if (pendingStart) { try { await pendingStart; } catch { /* a failed bind leaves nothing to close */ } }\n", "")],
    ["v2_modules:peer-sync-transfer-safe", (f) => edit(f, "server/peer_collab.mjs", "    for (const r of data.remotes) if (superseded(r)) delete data.received[r.remoteId];\n", "")],
    ["v2_modules:plugin-upgrade-transactional", (f) => edit(f, "server/plugins.mjs", "        fs.renameSync(installDir, backup);", "        fs.rmSync(installDir, { recursive: true, force: true });")],
    ["v2_modules:plugin-upgrade-transactional", (f) => edit(f, "server/plugins.mjs", "          fs.renameSync(backup, installDir);", "          void backup;")],
    ["v2_modules:plugin-upgrade-transactional", (f) => edit(f, "server/plugins.mjs", "      if (entryErr) throw new Error(entryErr);", "      void entryErr;")],
    ["v2_modules:plugin-upgrade-transactional", (f) => edit(f, "server/plugins.mjs", "      if (prev) state.plugins[manifest.id] = prev; else delete state.plugins[manifest.id];\n", "")],
    ["v2_modules:plugin-sandbox-open-gen", (f) => edit(f, "web/plugin_sandbox.js", "    if (stale()) return { pluginId: id, methods: [], cancelled: true }; // a newer open() / close() won: register nothing\n", "")],
    ["v2_modules:plugin-sandbox-open-gen", (f) => edit(f, "web/plugin_sandbox.js", "    bumpGen(pluginId); // cancels any open() of this plugin still awaiting\n", "")],
    ["v2_modules:cli-update-verified", (f) => edit(f, "server/cli_watcher.mjs", "const capabilities = h.ok ? parseHelpCapabilities(h.text) : null;", "const capabilities = parseHelpCapabilities(h.text);")],
    ["v2_modules:cli-update-verified", (f) => edit(f, "server/cli_watcher.mjs", "        ok: versionVerified, cliId,", "        ok: installExitOk, cliId,")],
    ["v2_modules:cli-update-verified", (f) => edit(f, "server/cli_watcher.mjs", "        r = await runImpl(\"npm\", [\"install\", \"-g\", `${pkg}@latest`], { timeout: UPDATE_TIMEOUT_MS });\n      } catch (err) {\n        r = { ok: false, stderr: String(err?.message || err) };\n      }", "        r = await runImpl(\"npm\", [\"install\", \"-g\", `${pkg}@latest`], { timeout: UPDATE_TIMEOUT_MS });\n      } catch (err) {\n        r = { ok: false, stderr: String(err?.message || err) };\n      } finally { updating.delete(cliId); }")],
    ["v2_modules:cli-update-verified", (f) => edit(f, "server/cli_watcher.mjs", "if (r.ok && r.versionVerified) updated.push(id);", "if (r.ok || r.installExitOk) updated.push(id);")],
    ["v2_modules:remote-approvals-bounded", (f) => edit(f, "server/remote_gateway.mjs", "        approvals.markFailed(r.ticket.id, why);\n", "")],
    ["v2_modules:remote-approvals-bounded", (f) => edit(f, "server/remote_gateway.mjs", "    listPending() {\n      prune();", "    listPending() {")],
    ["v2_modules:remote-approvals-bounded", (f) => edit(f, "server/remote_gateway.mjs", "      if (!Number.isFinite(onDisk) || t - onDisk >= DEVICE_LAST_SEEN_SAVE_MS) save();\n      else seenDirty = true;", "      save();")],
    ["v2_modules:remote-approvals-bounded", (f) => edit(f, "server/remote_gateway.mjs", "handleRemoteApprovals({ devices, approvals, device })", "handleRemoteApprovals({ devices, approvals, headers: req.headers })")],
    ["v2_modules:account-usage-honest", (f) => edit(f, "server/account_pool.mjs", "  if (v === null || v === undefined || typeof v === \"boolean\" || (typeof v === \"string\" && v.trim() === \"\")) return null;\n", "")],
    ["v2_modules:account-usage-honest", (f) => edit(f, "server/account_pool.mjs", "staleMs = DEFAULT_USAGE_FRESHNESS_MS } = {}) {", "staleMs = 5 * 60 * 1000 } = {}) {")],
    ["v2_modules:account-usage-honest", (f) => edit(f, "server/account_pool.mjs", "    if (existing && !(snap.updatedAt >= existing.updatedAt)) return", "    if (false) return")],
    ["v2_modules:account-usage-honest", (f) => edit(f, "server/account_pool.mjs", "    usage.delete(gone.id);", "    void gone;")],
    ["v2_modules:chat-import-deterministic-bounded", (f) => edit(f, "server/chat_import.mjs", "  cands.sort(compareCandidates);\n", "")],
    ["v2_modules:chat-import-deterministic-bounded", (f) => edit(f, "server/chat_import.mjs", "  return c.source === \"opencode\" ? `${base}|oc:${openCodeSiblingFingerprint(c.file)}` : base;", "  return base;")],
    ["v2_modules:chat-import-deterministic-bounded", (f) => edit(f, "server/chat_import.mjs", "  return parseFlexibleFile(c.file, c.stem, max);\n}", "  return parseFlexibleTranscript(readText(c.file, DOC_READ_MAX) || \"\", c.stem, { max });\n}")],
    ["v2_modules:chat-import-deterministic-bounded", (f) => edit(f, "server/chat_import.mjs", "export const PENDING_IMAGE_RAM_MAX = 32 * 1024 * 1024;", "export const PENDING_IMAGE_RAM_MAX = 512 * 1024 * 1024;")],
    ["v2_modules:chat-import-deterministic-bounded", (f) => edit(f, "server/chat_import.mjs", "      result.saveError = String(e?.message || e || \"save failed\").slice(0, 200);\n", "")],
    ["v2_modules:chat-import-deterministic-bounded", (f) => edit(f, "server/chat_import.mjs", "  const feeder = createFlexibleFeeder(T, meta);\n  const raw = String(text ?? \"\")", "  const feeder = { feed: (r) => feedFlexibleRecord(T, r, meta), head: () => null };\n  const raw = String(text ?? \"\")")],
    // RMT-03 / V2M-01: the push cap is the shared transfer ceiling
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "export const PEER_PUSH_MAX_BYTES = PEER_TRANSFER_MAX_BYTES;", "export const PEER_PUSH_MAX_BYTES = 64 * 1024;")],
    // DAT-03 (v2.4.5): the snapshot digest cache serves listings only; restore always hashes the whole file
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "export function inspectEncryptedBackup(filePath, { useCache = false, now = Date.now() } = {}) {", "export function inspectEncryptedBackup(filePath, { useCache = true, now = Date.now() } = {}) {")],
    // DAT-03 (v2.4.5 Astra): BigInt ns fingerprint, valid-only + TTL entries, scan-resistant admission, no symlink escape
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "try { return fs.statSync(fp, { bigint: true }); }", "try { return fs.statSync(fp); }")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "Boolean(fpr) && result.valid && after != null", "Boolean(fpr) && after != null")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "hit.fpr === fpr && digestFresh(hit, now)", "hit.fpr === fpr")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "    if (victim === undefined) return false; // scan resistance: never evict a live entry for a new miss\n", "    if (victim === undefined) victim = digestCache.keys().next().value;\n")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "  if (lst.isSymbolicLink() || !lst.isFile()) return true;", "  if (!lst.isFile()) return true;")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "      if (snapshotEscapes(filePath, root ??= canonicalDir(fs.realpathSync.native(s)))) continue;\n", "")],
    ["data_safety:backup-stores-manifest", (f) => edit(f, "server/backup_sync.mjs", "  return { header, bundle, bytes: buf.length, sha256: sha256(buf) };", "  return { header, bundle, bytes: buf.length, sha256: inspectEncryptedBackup(fp, { useCache: true }).sha256 };")],
    // CTX-01 (v2.4.5): a switch skipped mid-send is deferred and finished, never dropped
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "keepComposer: composerOwner() !== sendThreadId", "keepComposer: S.threadId !== sendThreadId")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "try { await sendInner(opts); } finally { S.sending = false; settleDraftSwitch();", "try { await sendInner(opts); } finally { S.sending = false;")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "  if (S.sending) { if (from !== to && S.draftOwner == null) S.draftOwner = from; return; }", "  if (S.sending) return;")],
    // CTX-01 (v2.4.5 Astra): null-origin sends, New Chat / import draft ownership, picker scoping, fork ownership
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "  if (S.threadId !== origThreadId) { // v2.4.5: a null origin", "  if (origThreadId && S.threadId !== origThreadId) { // v2.4.5: a null origin")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "      if (S.threadId !== origThreadId) { // v2.4.5 (CTX-01): switched chats while the new chat was being created", "      if (false) { // v2.4.5 (CTX-01): switched chats while the new chat was being created")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "    enterThreadDraft(t.id); // v2.4.5 (CTX-01)\n", "")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "  enterThreadDraft(th.id); // v2.4.5 (CTX-01): never let", "  void (th.id); // v2.4.5 (CTX-01): never let")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "    if (composerOwner() !== p.threadId) { restoreCapPickDraft(p); return; }\n", "")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "    if (!ownsBox) clearCapPickParked(p);\n", "")],
    ["data_safety:thread-pinned-before-await", (f) => edit(f, "web/app.js", "const boxMoves = ownerThreadId != null && S.sending && composerOwner() === ownerThreadId;", "const boxMoves = S.sending;")],
    // WRK-09 (v2.4.5): the test tier runner gates on the guards, rejects unregistered suites and serializes Chrome suites
    ["gates:run-guards-wired", (f) => edit(f, "scripts/test_tiers.mjs", "  const gate = runGuardsGate({ label: `test:${tier}` });\n  if (gate !== 0) process.exit(gate);\n", "")],
    ["gates:run-guards-wired", (f) => edit(f, "scripts/test_tiers.mjs", "  const { unregistered, missing } = registrationProblems();", "  const { unregistered, missing } = { unregistered: [], missing: [] };")],
    ["gates:run-guards-wired", (f) => edit(f, "scripts/test_tiers.mjs", "tier === \"browser\" ? 1 :", "tier === \"browser\" ? 4 :")],
    ["gates:run-guards-wired", (f) => edit(f, "package.json", "\"test:all\": \"node scripts/test_tiers.mjs all\"", "\"test:all\": \"npm run test:fast && npm run test:integration\"")],
    ["gates:run-guards-wired", (f) => edit(f, "scripts/test_tiers.mjs", "/\\bcreate[A-Za-z]*Server\\s*\\(|", "/")],
    ["gates:run-guards-wired", (f) => edit(f, "package.json", "\"test:fast\": \"node scripts/test_tiers.mjs fast\"", "\"test:fast\": \"node --test tests/version_sync.test.mjs\"")],
    ["doc_sync:rules-have-guards", (f) => append(f, "docs/DESIGN_RULES.md", "### GPU-99: Probe\n- Applies-To: src-tauri/**\n- Guard: gpu_surface:not-registered\n- Rule: probe")],
    ["doc_sync:checks-documented", (f) => edit(f, "docs/DESIGN_RULES.md", "- Guard: gpu_surface:no-synthetic-pinch", "- Guard: MANUAL")],
    ["doc_sync:manual-cap", (f) => append(f, "docs/DESIGN_RULES.md", [1, 2, 3].map((n) => `### WRK-9${n}: Probe ${n}\n- Applies-To: web/**\n- Guard: MANUAL\n- Rule: probe`).join("\n"))],
    ["doc_sync:contract-format", (f) => append(f, "docs/DESIGN_RULES.md", "### WRK-90: No rule line\n- Applies-To: web/**\n- Guard: MANUAL")],
  ];
  // The builder's own account folder is caught too (only when the account name is specific enough to be personal).
  const me = (() => { try { return String(os.userInfo().username || "").toLowerCase(); } catch { return ""; } })();
  if (me.length >= 4 && !SAFE_USER_NAMES.includes(me)) cases.push(["data_safety:no-personal-literals", (f) => f.set("web/zz_probe.js", `export const P = "${["E:", "Users", me].join("/")}";\n`)]);
  for (const [rule, mutate] of cases) {
    test(`catches a ${rule} violation`, async () => {
      const failing = await failingAfter(mutate);
      assert.ok(failing.includes(rule), `${rule} must fail; failing: ${failing.join(", ") || "none"}`);
    });
  }
});
