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
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/agent_browser.mjs", "if (action !== \"wait\" && !isOriginApproved(scope, origin)) {", "if (false) {")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/agent_browser.mjs", "    if (res?.needsApproval) {", "    if (false) {")],
    ["browser_privacy:agent-browser-gated", (f) => edit(f, "server/runners.mjs", "    cleanupPrompt(); browser.revoke();\n    const r = parserKind", "    cleanupPrompt();\n    const r = parserKind")],
    ["browser_privacy:agent-browser-gated", (f) => append(f, "server/agent_browser.mjs", "export const leak = () => process.env.HIVEMIND_ACCESS_TOKEN;")],
    // BG-05 (v2.4): CLI auto-update stays opt-in, gated, allowlisted and hidden
    ["background_commands:cli-update-gated", (f) => edit(f, "server/cli_watcher.mjs", "now = Date.now, autoUpdateEnabled = false } = {}) {", "now = Date.now, autoUpdateEnabled = true } = {}) {")],
    ["background_commands:cli-update-gated", (f) => edit(f, "server/cli_watcher.mjs", "    updating.add(cliId);\n    let r;\n    try {\n      r = await runImpl(\"npm\", [\"install\", \"-g\", `${pkg}@latest`], { timeout: UPDATE_TIMEOUT_MS });", "    updating.add(cliId);\n    let r;\n    try {\n      r = await runImpl(\"npm\", [\"install\", \"-g\", `${pkg}@latest`], { timeout: UPDATE_TIMEOUT_MS, shell: true });")],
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
    ["remote_companion:peer-sync-hardened", (f) => edit(f, "server/peer_collab.mjs", "export const PEER_PUSH_MAX_BYTES = 64 * 1024;", "export const PEER_PUSH_MAX_BYTES = 64 * 1024 * 1024;")],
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
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "server/agent_browser.mjs", "    endActive(gone.scope);\n", "")],
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "server/index.mjs", "for (const live of agentBrowser.listActive()) res.write(sseFrame(\"agent_browser_active\", live));", "")],
    ["browser_privacy:watch-agent-click-only", (f) => edit(f, "web/styles.css", ".watch-agent-row { display: flex;", ".watch-agent-row { position: absolute; display: flex;")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "                apply_clean_user_agent(&core);\n", "")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "const EDGE_TOKENS: [&str; 4] = [\"Edg/\", \"EdgA/\", \"EdgW/\", \"EdgiOS/\"];", "const EDGE_TOKENS: [&str; 1] = [\"Edg/\"];")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "builder = builder.user_agent(ua);", "let _ = ua;")],
    ["browser_privacy:clean-chromium-ua", (f) => edit(f, "src-tauri/src/native_browser.rs", "iframe[name=\"callout\"][src*=\"ogs.google.com/widget/callout\"], ", "")],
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
