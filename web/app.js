import { uiMemory } from "./ui_memory.js"; // v1.2.34 FIRST: brings the saved hmd_* state back before anything below reads it
import { createComposerMenu, steerRequest, BATCH_SLASH_ROW, isBatchCommand, batchPreviewCardHtml } from "./composer_menu.js";
import { buildSidebarModel, byPinThenRecent, projFoldKey, folderButtonTip, FOLDER_SVG } from "./sidebar_tree.js"; // v1.2.18 merged sidebar
import { shouldMarkUnread, threadsToMarkRead, foldedUnreadHtml } from "./unread_tracker.js"; // v1.3.29 unread chat badges
import { whenInitialPanelsReady } from "./reveal_gate.js"; // v1.3.35 main_painted waits for every initial panel
import { createContextWidget } from "./context_widget.js";
// Hivemind Desktop web UI — main module (top bar, sidebar, chat, diffs, terminal, dashboard, style switch).
//
// Owns: the shared window state, the wiring between all panels, the chat view and chat box, and the live event stream.
// Does NOT own: saved data (the server does), what a panel looks like inside (one module per panel), or how panes are arranged (flex_dock.js).
// Data flow: server state and live events -> shared state -> render functions -> page. A click asks the server, and the next refresh shows the result.
// Partners: api.js (calls, toasts), state_refresh.js, render_utils.js, browser_panel.js, settings_modal.js, composer_memory.js, context_menu.js.
// Rules: CTX-01, CTX-02 and CTX-04 (text stays in its chat), DAT-08 (slim refreshes), BRW-03, BRW-04, MNU-07, WRK-12, WRK-21, WRK-22, GPU-00.
// Order matters: this file runs from top to bottom while the window opens, so a value must stand above the first line that uses it at once.
import { api, esc, $, $$, bus, toast, providerColor, setProviderMeta, shortName, longName, fmtPct, fmtElapsed, withToken, authToken, apiDelete, apiPatch } from "./api.js";
import { capabilityPickerHtml, routedPillHtml, capPickTarget } from "./capability_picker.js";
import { createMetricsWidget } from "./metrics_widget.js";
import { createArcade } from "./arcade.js";
import { createBoard } from "./board_graph.js";
import { createStudioTab } from "./studio_hive_view.js"; // v2.6.0 Studio tab: Hive View · Kanban · Graph · Council
import { createStudioSetup, askMidJob, studioError } from "./studio_setup.js";
import { createProjectWizard } from "./project_wizard.js";
import { createStudioCards } from "./hill_card.js";
import { createPivotCard } from "./pivot_card.js";
import { createSettings, settingsSearchIndex } from "./settings_modal.js";
import { createSeasons, SEASON_ICON, SEASON_LABEL, SEASON_TIP, isSeason } from "./seasons.js";
import { createDock, observeShape } from "./flex_dock.js";
import { createUsage, elapsedPace, signInToastText } from "./usage_chart.js";
import { createCommandsStrip, splitLead, joinLead } from "./commands_strip.js";
import { PANEL_IDS, PANEL_TITLES, STAGE_PANELS, ASPECT_LABELS, aspectBucket, defaultLayout, migrateLayout, profileForBucket, forkAspectProfileOnEdit, profileNames, recordAspectProfile, saveProfile, renameProfile, deleteProfile, exportProfiles, importProfiles, isBuiltinProfile, activeTree, tabsNode, hasPanel, findTabs, isMergedStage, DEFAULT_PROFILE, isPanelId, isChatPane, chatPaneId, threadOfPane, profileOptions, aspectBucketSticky, duplicateProfile, renameBuiltinProfile, builtinTree, panelSpot } from "./flex_tree.js";
import { createHoldMove, beginResize } from "./hold_move.js";
import { frameCoalescer, isResizing, onResizeEnd, cssZoom } from "./hold_move.js"; // v1.2.13 drag-time frame coalescing / deferral
import { applyAppearance, withDefaults } from "./customizer.js";
import { pinToBottom, diffLineHtml, inlineImageUrls, baseName, projectNameFromFolder, renderMarkdown, stripImportWrappers, msgTimeHtml, stepsHtml, attachmentsHtml, userAttachmentsHtml, relTime, footTimeHtml, formatMsgTimeFull, usagePillHtml, queueChipsHtml, filesFromTransfer, copyReplyFromClick, importedReplyParts, vizFramesHtml, fileChangesHtml, chatPartSig, formatElapsed, activityLabel, insertLiveMessage, permissionCardHtml, choiceCardHtml, choicePanelHtml, latestChoiceCardId, pendingChoiceCard, pendingChoiceCards, choiceAnswerChangeable, choiceRevision, hiddenChoiceAnswerIndexes, applyMessageMeta } from "./render_utils.js";
import { createContextMenu } from "./context_menu.js";
import { threadMenu, projectMenu, fileLinkMenu, imageMenu, webLinkMenu, messageMenu, beeMenu, panelMenu, editMenu, panelSubmenu, dividerMenu, topBarMenu, autoHideItem } from "./menu_items.js";
import { createSidePreview } from "./side_preview.js";
import { flattenAnnotatedImage, formatAnnotationNotes, summarizeAnnotation, annotationFileName, hasAnnotation } from "./image_annotator.js"; // v1.2.18 Wave 3
import { createVoice, isVoicePttBlocked } from "./voice.js";
import { createAudioFocus } from "./audio_focus.js"; // v2.2.0 single-audio-source auto-pause (Browser tabs + Read Aloud + Voice)
import { createFileExplorer, isImageFilePath } from "./file_explorer.js"; // v1.3.0 Project File Explorer
import { createChatSearch, shouldHandleChatFind } from "./chat_search.js"; // v1.3.0 In-thread Ctrl+F search
import { syncPluginStyles, SOURCE_BADGE } from "./extensions_panel.js";
import { openChatImport } from "./chat_import_modal.js";
import { beesHtml, beeSections, beeDisplayName, activeDepts, FINISHED_PAGE } from "./bees_panel.js";
import { createBeeLiveStatus } from "./bee_live_status.js"; // v1.3.10 live "currently doing…" line on running bee cards
import { idleLabel, isStalled, WORKER_STALL_SEC, headCueForEvent, HEAD_READING_HOLD_MS } from "./worker_activity.js"; // v2.1.7 bee idle / stall row
import { createScheduledPanel } from "./scheduled_panel.js";
import { createBrowserPanel } from "./browser_panel.js"; // v1.2.22 Built-In Interactive Browser
import { attachRichChat, enhanceLongBlocks, attachBoardKanbanToggle, workersToKanbanCards, attachDiffComments, refreshDiffComments, attachUsageLedgerSummary } from "./v2_ui_bridge.js"; // v2.0.0 Int 4A: Phase 2/3 UI glue
import { createPlanPanel } from "./plan_panel.js"; // v1.2.24 Dockable planned.md Checklist Panel
import { createSketchpadPanel } from "./sketchpad.js"; // v1.2.34 Dockable Sketchpad stage panel
import { createLensZoom } from "./lens_zoom.js"; // v1.3.0 App-wide camera-lens zoom (v1.3.31: Left Alt + Mouse wheel)
import { createWorkTimersUi } from "./work_timers_ui.js"; // v1.2.29 Start Work / Stop Work timers
import { ACTION_BY_ID, buildKeymap, migrateKeybinds, defaultKeybinds, comboFromKeyEvent, isTypingTarget, isAltGrTyping, recorder as keybindRecorder, shortcutFor, prettyShortcut } from "./keybinds.js";
import { createQuickSearch, messageResultItems, studioSearchItems } from "./quick_search.js";
import { stateRefreshSeq, compactStateUrl, threadMessagesComplete, completeThreadIds, mergeLoadedMessages } from "./state_refresh.js"; // v2.4.2 DAT-08
import { precedingUserIndexes } from "./chat_turns.js"; // v2.4.5 linear preceding-user lookup in renderChat()
import { createQuickTour, shouldAutoOpenTour } from "./quick_tour.js";
import { createFirstLaunchSetup, shouldAutoOpenSetup } from "./first_launch_setup.js"; // v1.3.18 First-Time Launch / Quick Setup
import { cliBadgeHtml, cliIconKey, cliIconSvg } from "./cli_icons.js";
import { attachModelDrag, applyProviderOrder, splitModelGroups } from "./model_drag.js"; // v1.2.18 pointer-based card reorder (v1.2.20: two sections)
import { createPriorityCycle } from "./priority_cycle.js";
import { createTurnScrubber } from "./turn_scrubber.js";
import { installChatPaneFocus } from "./chat_pane_focus.js"; // v1.3.29 click anywhere in Chat -> caret in the chat box
import { createChatFollow, followToEnd, isAtBottom } from "./chat_autoscroll.js"; // v1.3.29 smart stick-to-bottom
import { stepChecklistHtml, patchStepCards } from "./step_checklist.js"; // v1.2.34 live step checklist
import { createUpdateUi } from "./update_ui.js"; // v1.2.34 one-click update
import { createChatBackdrop } from "./chat_backdrop.js"; // v1.2.34 feathered reading column behind the chat text
import { createAiHeadBackdrop, glowPercentToIntensity, resolveHeadState } from "./honeycomb_head.js"; // v2.0.0 Phase 5B honeycomb AI head behind the chat (default off)
import { chatRestMetrics, readThreadScroll, saveThreadScroll, captureChatAnchor, anchorScrollTop } from "./chat_rest.js"; // v1.2.34 40 % rest height + per-thread scroll memory
import { createAutoHide, createTopBarAutoHide } from "./auto_hide.js"; // v1.2.34 / v1.3.0 tuck sidebars & top bar off the edge, hover to slide out
import { createQuickLaunch } from "./quick_launch.js"; // v1.2.34 shortcut bar under the chat window
import { createComposerMemory } from "./composer_memory.js"; // v1.2.34 unsent drafts + chat box height per thread
import { createChatPills, newestUnseen, firstLineSeen, jumpTopPx, NEW_PILL_TEXT } from "./chat_pills.js"; // v1.2.34 new-messages + status pills
import { newModelsToast } from "./cli_updates_panel.js"; // v2.5.0 deduplicated "New models ready" toast
import { modelsRefreshToast } from "./model_drag.js"; // v1.2.28 one-click "Update Models" toast text
import { createDockDensity, DENSITY_PANELS } from "./dock_density.js"; // v1.2.30 right-dock auto density (no inner scrollbars)
import { createRefreshButton } from "./refresh_button.js"; // v1.2.30 never-stuck top-bar Refresh
import { projectPillState, chatHeaderModel, composerPlaceholder, effectiveProjectId } from "./chat_header.js"; // v1.2.30 muted "— Imported" pill + centered chat title; v2.1.5 standalone-chat project scoping
import { createBackgrounds } from "./bg_slideshow.js"; // v1.2.30 global / per-panel backgrounds + folder slideshow
import { createSpellEngine } from "./spell.js"; // offline US/UK/AU spelling engine (lazy-loaded)
import { createSpellController } from "./spell_ui.js"; // right-click spelling suggestions + live chat auto-correct
import { createSpellUnderlines } from "./spell_underline.js"; // v1.3.26 red wavy underlines from Hivemind's own checker
import { prepareImageAttachment, MAX_IMAGE_INPUT_BYTES, SUPPORTED_IMAGE_MIMES, formatBytes, attachmentChipTip } from "./image_shrink.js";
import { createToolCooldowns } from "./tool_cooldowns.js"; // v2.8.4 (HST-12) image tools strip
import { classifyLinkTarget, linkClickAction, mediaKind } from "./link_click.js"; // v2.3 Settings › Chat Links
import { watchPopoverRoom } from "./popover_room.js"; // v2.3 MNU-07: composer / slash / context popovers clamp inside Chat
import { createTopNoticeDock } from "./top_notices.js"; // v2.3 MNU-07: update card + lens pill sit in the top bar over a Browser
import { createAppActionCards, appActionCardHtml, askQueenHtml, appCardSig } from "./app_action_card.js"; // v2.10.0 (ACT-03)
import { createWatchAgent, watchAgentHtml } from "./watch_agent.js"; // v2.4.1: "Watch Agent" pill above the chat box

// v1.2.13 signature guard: background refreshes (SSE `state`, providers, metrics) re-render panels with the same
// markup most of the time; an unchanged panel keeps its DOM (no rebuild, no layout / paint, hover + focus survive).
const htmlMemo = new WeakMap();
function setHtml(el, html) {
  if (!el) return false;
  const m = htmlMemo.get(el);
  if (m && m.html === html && el.firstChild === m.first && el.childNodes.length === m.n) return false;
  el.innerHTML = html;
  htmlMemo.set(el, { html, first: el.firstChild, n: el.childNodes.length });
  return true;
}

// ==== Boot basics — what everything below needs at once, and the signal that the window may appear ====
// ------------------------------------------------------------------ v1.2.9 boot environment (declared FIRST)
// Everything that top-level code reads while this module is still evaluating lives here, above every IIFE / eager
// factory call. v1.2.8 declared IN_SHELL ~1,700 lines further down while the eager createSettings({ pickFolder:
// IN_SHELL ? … }) argument read it during module evaluation -> "ReferenceError: Cannot access 'IN_SHELL' before
// initialization" aborted app.js and left the window blank below the titlebar. tests/v129_boot_hotfix.test.mjs guards it.
const shellIpc = window.__TAURI_INTERNALS__?.invoke ? window.__TAURI_INTERNALS__ : null;
const IN_SHELL = Boolean(shellIpc);
const OVERLAY_MENU_SUPPORTED = () => IN_SHELL && Boolean(window.__TAURI_INTERNALS__?.metadata || window.__hmdTestOverlayMenu);
const shellInvoke = (cmd, args = {}) => (shellIpc ? shellIpc.invoke(cmd, args) : Promise.reject(new Error("only inside the desktop app")));
let beeLiveCtl = null; // v1.3.10 live bee-card line controller (renderBees can run during module evaluation)
const beeActivity = new Map(); // v2.1.7: workerId -> { startedAt, lastActivityAt, lastActivityText, stallAfterSec } from worker_event
let lensZoom = null; // v1.3.31 declared up front so browserPanel cross-pane Left Alt callbacks never hit TDZ

// ------------------------------------------------------------------ v1.2.9 honeycomb jigsaw handoff (main_painted)
// The boot-created desktop window (window.__HMD_REVEAL__ comes from the shell's initialization script) is shown
// DWM-cloaked: WebView2 paints the real live DOM without it appearing on screen. Once the first real render (panes,
// theme, sidebar, chats) has been painted, app.js tells the shell `main_painted`; the shell then captures the window
// 1:1 (CapturePreview) and assembles it piece by piece in the transparent web/reveal.html window before uncloaking this
// one underneath. There is NO cover canvas over this page any more — nothing in here can ever block or blank it.
// Failsafe: the signal is sent after at most MAIN_PAINTED_FALLBACK_MS even if the first render never completes (and the
// shell has its own timeout), so the window can never stay cloaked.
const MAIN_PAINTED_FALLBACK_MS = 14000;
// v1.3.36: generous ceiling so heavy cold boots (large state.json + background image decode) finish before the jigsaw
// screenshot; fast boots still fire immediately the moment all panels, fonts, and wallpapers settle.
const PANELS_GATE_BUDGET_MS = 12000;
const BOOT_T0 = typeof performance !== "undefined" ? performance.now() : 0;
let mainPaintedSent = false;
let initialStateReady = false;
function revealMotionAllowed() {
  try {
    const q = new URLSearchParams(location.search);
    return !(q.get("noReveal") === "1" || q.has("popout") || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true);
  } catch { return false; }
}
function signalMainPainted(reason) {
  try {
    if (mainPaintedSent || !IN_SHELL || !window.__HMD_REVEAL__) return;
    mainPaintedSent = true;
    // v1.3.36: never play the hexagon jigsaw on a blank/timed-out frame — uncloak cleanly instead.
    const motion = reason !== "fallback" && reason !== "gate-timeout" && initialStateReady && revealMotionAllowed();
    shellInvoke("main_painted", { motion, reason }).catch(() => {});
  } catch { /* the shell's own timeout uncloaks the window */ }
}
// after the first COMPLETE render (every initial panel settled + fonts + backgrounds, see web/reveal_gate.js): two
// animation frames = laid out AND painted (a timer covers a stalled frame clock; it only starts once everything is in)
function afterFirstPaint(reason = "painted") {
  try { requestAnimationFrame(() => requestAnimationFrame(() => signalMainPainted(reason))); } catch { /* timer below */ }
  setTimeout(() => signalMainPainted(reason === "painted" ? "painted-timer" : reason), 600);
}
setTimeout(() => signalMainPainted("fallback"), MAIN_PAINTED_FALLBACK_MS);

// v1.2.32: Queen reply footer names the tier that answered: "⚡ Fast Coordinator · Sonnet 5.5 Medium" or
// "Deep Queen · Fable 5.2 High" (older replies without a tier keep the plain seat name).
function queenTierBadge(meta, prov) {
  const tier = meta?.queenTier;
  if (tier !== "fast" && tier !== "deep") return esc(prov);
  const label = String(meta.queenModel || "").replace(/^(?:Fast Coordinator|Deep Queen) · /, "") || prov;
  const tip = esc(meta.tierReason ? `${tier === "fast" ? "Fast Coordinator" : "Deep Queen"}: ${meta.tierReason}` : "");
  return tier === "fast"
    ? `<span class="q-tier fast"${tip ? ` data-tip="${tip}"` : ""}>⚡ Fast Coordinator</span> · ${esc(label)}`
    : `<span class="q-tier deep"${tip ? ` data-tip="${tip}"` : ""}>Deep Queen</span> · ${esc(label)}`;
}

// ==== App state — one shared object; panels read it at the moment they draw ====
const S = {
  st: null, prov: null, ext: null, tab: "chat", threadId: localStorage.getItem("hmd_thread") || null,
  live: new Map(), thinking: new Map(), thinkingSince: new Map(), activity: new Map(), attachments: [], planned: null, git: null, term: { session: null }, endArmedAt: 0,
  // v1.2.5: threads whose Queen turn is running, their queued messages, the inline Edit & Resend box, empty-project chat
  busy: new Set(), queue: new Map(), editing: null, reopenChoice: null, choiceDrafts: new Map(), newChatReady: !localStorage.getItem("hmd_thread") && localStorage.getItem("hmd_new_chat") === "1", // v1.2.34: an empty New chat comes back as one
  held: new Set(), // v1.2.15: threads whose message queue is held after a chat-box Stop
  draftOwner: null, // v2.4.5: thread whose text the chat box still holds after a switch skipped mid-send (see switchDraft)
  pausedBy: new Map(), // v1.2.26 audit R2: threadId -> why its queue waits ("plan" | "choice" | "permission" | "stopped" | "busy")
  browserApprovals: new Map(), // v2.3 (BRW-04): approvalId -> pending agent browser approval card (new site / password / download / purchase)
  watchAgent: createWatchAgent(), // v2.4.1: live background agent-… Browser tabs (agent_browser_active) for the Watch Agent pill
};
const PROTO_LABEL = { full_tilt: "Full Tilt", normal: "Normal", wind_down: "Wind Down", end_now: "End Now" };

const metricsWidget = createMetricsWidget($("#metricsWidget"));
const arcade = createArcade($("#view-arcade"));
// v1.2.30 All Hives: every project's hive (threads, workers, pending cards, current wave) + click-to-switch project
const hivePlanned = { at: 0, map: {} };
async function loadHivePlans(force = false) {
  if (!force && Date.now() - hivePlanned.at < 15_000) return;
  hivePlanned.at = Date.now();
  const out = {};
  await Promise.all((S.st?.projects || []).slice(0, 24).map(async (p) => {
    try { const r = await api(`/api/planned?projectId=${encodeURIComponent(p.id)}`); if (r?.current) out[p.id] = r.current; } catch { /* no plan */ }
  }));
  hivePlanned.map = out;
  board.refresh();
}
const board = createBoard($("#view-board"), {
  onStop: (id) => stopWorker(id),
  getHives: () => ({ projects: S.st?.projects || [], threads: S.st?.threads || [], messages: S.st?.messages || {}, activeProjectId: S.st?.activeProjectId || null,
    planned: { ...hivePlanned.map, ...(S.st?.activeProjectId && S.planned?.current ? { [S.st.activeProjectId]: S.planned.current } : {}) } }),
  onSelectProject: (id) => { if (id && id !== S.st?.activeProjectId) selectProject(id).then(() => board.refresh()); },
  loadWorker: (id) => api(`/api/workers/${encodeURIComponent(id)}`).then((r) => r?.worker || null), // v2.4.2 DAT-08: full bee output on demand
});
// v2.0.0 Int 4A: Graph | Kanban toggle (defaults to Graph; dropping a card on Done always asks first).
let kanbanView = null; // v2.6.0: the Studio sub-bar switches it
try { kanbanView = attachBoardKanbanToggle($("#view-board"), { getCards: () => workersToKanbanCards((S.st?.workers || []).filter((w) => !S.st?.activeProjectId || studioDeptIds().has(w.deptId) || (S.st.threads || []).find((t) => t.id === w.threadId)?.projectId === S.st.activeProjectId), { departments: studioCtx().summary?.departments }),
  confirm: (text) => confirmBox({ title: /^Merge worktree/.test(text) ? "Merge & mark Done?" : "Mark Done?", text, ok: /^Merge worktree/.test(text) ? "Merge" : "Mark Done", danger: false }),
  // v2.0.0 Beta.2-3: worktree cards dropped on Done run the SAME merge route as the Diffs / Bees "Merge" button (a 409 conflict / dirty tree / busy bee throws -> card stays put).
  onMergeWorktree: async (card) => { const pid = card.projectId || S.st?.activeProjectId || ""; if (!pid) throw new Error("select the bee's project first");
    const r = await api(`/api/projects/${enc(pid)}/worktrees/${enc(card.workerId || card.id)}/merge`, { confirm: true }); refreshState().then(() => board.refresh()).catch(() => {}); return r; },
  notify: (t, o) => toast(t, { ms: 4000, ...o }),
  onMove: ({ toColumn, merged }) => { if (!merged) toast(`Moved to ${toColumn} (board view only)`, { ms: 1600 }); } }); } catch (e) { console.warn("[v2] kanban toggle", e); }
// ==== Hive Studio — its switch, cards, setup and the look into a department ====
// ------------------------------------------------------------------ v2.6.0 Hive Studio (all UI state; the server owns the data)
/** The open chat's project (CTX-02), its Studio switches, slim summary and Queen seat. */
function studioCtx() {
  const project = currentProject(); const studio = project?.studio || null; const summary = (project && S.st?.studioSummary?.[project.id]) || null; const q = queenSeat();
  return { projectId: project?.id || null, projectName: project?.name || "", threadId: S.threadId, studio, summary, enabled: studio?.enabled === true, job: summary?.activeJob || null, departments: summary?.departments || [],
    workers: S.st?.workers || [], queen: { label: q.label, color: providerColor(q.pid), working: (S.st?.workers || []).some((w) => w.role === "queen" && w.status === "working") } };
}
function studioDeptIds() { const c = studioCtx(); return new Set(c.enabled ? c.departments.map((d) => d.id) : []); }
/** Re-render the chat after a Studio card changed; the file picker keeps its scroll position and keyboard focus. */
function renderStudioCards() {
  const list = $("#chatList"); const top = list.querySelector(".hs-files")?.scrollTop || 0; const ae = document.activeElement;
  const key = list.contains(ae) && ae.closest(".hs-card") ? ["restoreFile", "climbConsent"].find((k) => ae.dataset[k] !== undefined) : null;
  const val = key ? ae.dataset[key] : null;
  renderChat();
  const files = list.querySelector(".hs-files");
  if (files && top) files.scrollTop = top;
  if (key)
    [...list.querySelectorAll(".hs-card input")].find((x) => x.dataset[key] === val)?.focus({ preventScroll: true });
}
const studioCards = createStudioCards({
  api, toast: (t, o) => toast(t, o), confirmBox: (o) => confirmBox(o), getContext: () => studioCtx(), isBusy: (tid) => threadIsBusy(tid), rerender: () => renderStudioCards(), refresh: () => refreshSoon(),
  openCouncil: (runId) => { setTab("board"); studioTab.openCouncil(runId); },
  imageUrlOf: (c) => (typeof c?.previewUrl === "string" && c.previewUrl.startsWith("/api/") ? withToken(c.previewUrl) : ""),
});
/** v2.9.0: the proof gate card of a project with a production contract. */
const pivotCard = createPivotCard({
  api, toast: (t, o) => toast(t, o), confirmBox: (o) => confirmBox(o), getContext: () => studioCtx(), isBusy: (tid) => threadIsBusy(tid), rerender: () => renderStudioCards(), refresh: () => refreshSoon(),
  urlOf: (u) => withToken(u), openImage: (u, from) => openLightbox(u, from),
  prefill: (text) => { const box = $("#composer"); box.value = box.value.trim() ? `${box.value.trimEnd()}\n\n${text}` : text; box.dispatchEvent(new Event("input", { bubbles: true })); box.focus(); box.setSelectionRange(box.value.length, box.value.length); },
});
/** v2.10.0: Queen Bee's suggested changes of the app itself, one click each. */
const appActionCards = createAppActionCards({
  api, toast: (t, o) => toast(t, o), refresh: () => refreshSoon(),
  openPanel: (leaf) => (leaf === "board" ? setTab("board") : settings.open(leaf.split("::")[0], { leaf })),
});
const studioSetup = createStudioSetup({
  modal: (h, o) => modal(h, o), confirmBox: (o) => confirmBox(o), toast: (t, o) => toast(t, o), api, apiPatch, apiDelete, storage: localStorage,
  getCatalog: () => S.st?.modelCatalog || [], getContext: () => studioCtx(), isJobLive: () => studioJobLive(), onSaved: () => refreshState(),
});
// v2.7.0 ✨ Guided Project Creator (sidebar button, Studio tab, quick search)
const projectWizard = createProjectWizard({
  modal: (h, o) => modal(h, o), confirmBox: (o) => confirmBox(o), toast: (t, o) => toast(t, o), api,
  pickFolder: IN_SHELL ? (title) => shellInvoke("win_pick_folder", { title }) : null,
  onCreated: () => refreshState(),
  async openProject({ project, thread, studio }, { setup = false } = {}) {
    try {
      await refreshState(); await selectProject(project.id);
      if (thread?.id && S.threadId !== thread.id) openThread(thread.id);
      setTab("board");
      if (studio?.enabled) studioTab.onToggled();
      if (setup) studioSetup.open();
    } catch (e) { toast(e.message, { error: true }); }
  },
});
const studioTab = createStudioTab($("#view-board"), {
  api, toast: (t, o) => toast(t, o), confirmBox: (o) => confirmBox(o), promptText: (o) => promptText(o), modal: (h, o) => modal(h, o), color: (id) => providerColor(id), shortName: (id) => shortName(id), storage: localStorage,
  getContext: () => studioCtx(), liveText: (id) => S.live.get(id) || "", board, getKanban: () => kanbanView, cards: studioCards,
  openSetup: (o) => studioSetup.open(o), openWizard: () => projectWizard.open(), setEnabled: (on) => setStudioEnabled(on), stopWorker: (id) => stopWorker(id), worktreeAction: (b) => worktreeAction(b),
  peekDept: (id) => peekDept(id), reviewFiles: (id) => reviewSnapshot(id), refresh: () => refreshSoon(),
});
/** Open the before / after file picker of one saved snapshot in the chat (a Studio job's, or one ordinary bee's). */
function reviewSnapshot(id) {
  if (!S.threadId) {
    toast("Open a chat first, then review the files", { ms: 2400 });
    return;
  }
  setTab("chat");
  studioCards.openRestore(id);
}
function studioJobLive() { const j = studioCtx().job; return Boolean(j) && ["running", "resting", "working", "waiting", "planning", "reviewing", "queued"].includes(j.status); }
/** Turn Studio ON / OFF for the open project. A running job is finished or parked first, by the user's choice. */
async function setStudioEnabled(on) {
  const c = studioCtx();
  if (!c.projectId) {
    toast("Open a project first", { ms: 2000 });
    return false;
  }
  let midJobAction = null;
  let r;
  if (!on && studioJobLive()) {
    midJobAction = await askMidJob(modal, { what: "Hive Studio" });
    if (!midJobAction) return false;
  }
  try {
    r = await api("/api/v2/studio/config", { projectId: c.projectId, patch: { enabled: on }, ...(midJobAction ? { midJobAction } : {}) });
  } catch (e) {
    toast(`Hive Studio was not changed: ${studioError(e)}`, { error: true });
    return false;
  }
  await refreshState();
  if (r?.pending === true) { toast(`Hive Studio turns ${on ? "on" : "off"} as soon as the running step has ended`, { ms: 3500 }); return true; }
  // The fresh state decides, not the click: the switch only counts as changed once the server shows it.
  if (studioCtx().enabled !== on) { toast("The server did not confirm the change. Try again.", { error: true }); return false; }
  studioTab.onToggled();
  toast(on ? "⬢ Hive Studio is on" : "Hive Studio is off", { ms: 1800 });
  if (on && !studioCtx().departments.length) studioSetup.open();
  return true;
}
const toggleStudio = () => setStudioEnabled(!studioCtx().enabled);
function renderStudioRow() {
  const c = studioCtx();
  const b = $("#studioToggle");
  if (!b) return;
  const n = c.departments.length;
  b.setAttribute("aria-checked", String(c.enabled)); b.classList.toggle("on", c.enabled); b.disabled = !c.projectId; $("#studioSetup").disabled = !c.projectId;
  $("#studioState").textContent = c.enabled ? "ON" : "OFF";
  $("#studioMeta").textContent = !c.projectId ? "Open a project" : c.enabled ? `${n} ${n === 1 ? "dept" : "depts"} · ${activeDepts(c.departments).length} active` : "";
}
$("#studioToggle").addEventListener("click", async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  try { await toggleStudio(); } finally { renderStudioRow(); }
});
$("#studioSetup").addEventListener("click", () => studioSetup.open());
/** Everything that shows Studio state outside the chat. */
function renderStudio() { studioProject = currentProjectId() || null; renderStudioRow(); studioTab.render(); }
let studioProject = null;
function studioProjectSwitched() { mediaStudio?.contextChanged(); const pid = currentProjectId() || null; if (pid === studioProject) return; studioProject = pid; beesDepts.query = ""; renderBees(); renderStudio(); }
/** A live run / summary event landed: repaint the panels, and the chat (its cards) of that project. */
function studioChanged(projectId) {
  if (projectId !== studioCtx().projectId) return;
  whenIdle("studio", () => {
    renderBees();
    renderStudioRow();
    studioTab.onSummary();
    renderStudioCards();
  });
}
function applyStudioRun(key, d) {
  const job = S.st?.studioSummary?.[d?.projectId]?.activeJob;
  if (!d?.run) return;
  if (!job) {
    refreshSoon();
    return;
  }
  job[key] = { ...(job[key] || {}), ...d.run, runId: d.run.runId || d.run.id || job[key]?.runId };
  studioChanged(d.projectId);
}
/** Read-only look at a department's hidden thread beside the chat. The id "dept:<id>" is never a real thread id. */
async function peekDept(id, { focus = true } = {}) {
  const d = studioCtx().departments.find((x) => x.id === id);
  try {
    const r = await api(`/api/v2/studio/departments/${encodeURIComponent(id)}/detail`);
    if (!focus && sidePreview.threadId !== `dept:${id}`) return; // closed or replaced while loading
    const name = r?.department?.name || d?.name || "Department";
    const html = (r?.leadMessages || []).map((m) => `<div class="sp-msg ${m.role === "user" ? "user" : "queen"}"><div class="msg-head">${m.role === "user" ? "Queen Bee" : `${esc(name)} Lead`}${msgTimeHtml(m.at)}</div><div class="msg-body">${md(String(m.text || ""))}</div></div>`).join("");
    if (focus) setTab("chat");
    sidePreview.showThread({ id: `dept:${id}`, title: `${r?.department?.icon || d?.icon || "🐝"} ${name}`, html });
  } catch (e) { if (focus) toast(`The department thread could not be opened: ${e.message}`, { error: true }); }
}
const isDeptPeek = (id) => typeof id === "string" && id.startsWith("dept:");
let peekTimer = 0;
function refreshPeek() {
  if (sidePreview.mode !== "thread" || !isDeptPeek(sidePreview.threadId)) return;
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => {
    if (isDeptPeek(sidePreview.threadId)) peekDept(sidePreview.threadId.slice(5), { focus: false });
  }, 800);
}
/** Bee cards and menus open the worker Inspector, which lives in the Graph view. */
function inspectWorker(id) {
  studioTab.setSub("graph", { remember: false });
  setTab("board");
  board.inspect(id);
}
// ==== Stage panels — schedules, Browser, Plan, Sketchpad and work timers ====
// v1.2.1 Scheduled Tasks stage panel ("Open Thread" jumps to that run's chat thread).
const scheduled = createScheduledPanel($("#view-scheduled"), {
  api, apiDelete, esc, toast: (t, o) => toast(t, o),
  confirmBox: (o) => confirmBox(o),
  getProjects: () => S.st?.projects || [], getActiveProjectId: () => S.st?.activeProjectId || null,
  openThread: (id) => openImportedThread({ id }),
});
let topBarAutoHide = null; // v1.3.0 Wave 6: independent HMD top-bar auto-hide (initialized at boot)
// v1.2.22 Built-In Interactive Browser stage panel. v2.3 (BRW-03): ONE engine — the native signed-in WebView2 Browser of the
// main window; pop-outs and plain browser tabs show an honest "lives in the main Hivemind window" notice (no hidden Chrome).
const browserPanel = createBrowserPanel($("#view-browser"), {
  api, apiPatch, apiDelete, withToken, esc, toast: (t, o) => toast(t, o),
  attach: (f) => { attach(f); }, annotate: (t) => annotateInSidePanel(t), openExternal: (u) => openExternal(u),
  pickFolder: IN_SHELL ? (title) => shellInvoke("win_pick_folder", { title }) : null,
  // v1.3.0 tabs: Hivemind's own keybinds always win over the browser's shortcuts, also when the keys are pressed in a page
  getBlockedCombos: () => getBlockedCombos(), promptText: (o) => promptText(o), promptColor: (o) => promptColor(o),
  runCombo: (combo) => {
    const id = keymap.keys.get(combo);
    if (id) { try { runKeyAction(id); } catch (err) { failToast(err); } }
  },
  isMenuOpen: () => ctxMenu.isOpen,
  openOverlayMenu: (items, x, y) => (OVERLAY_MENU_SUPPORTED() ? ctxMenu.open(items, x, y) : false),
  getTopBarAutoHide: () => Boolean(topBarAutoHide?.enabled),
  toggleTopBarAutoHide: () => topBarAutoHide?.toggle(),
  openOptionsPage: (id) => settings.open(id),
  onPaneDrag: (e, handle) => dock?.beginDrag("browser", e, handle, { body: true }),
  onPaneMiddleClick: (combo) => {
    const pane = $("#view-browser")?.closest(".dock-pane");
    if (!pane) return;
    const name = dock.paneMiddleAction(pane, combo); // same resolver as the main UI: Ctrl+middle-click closes the Browser
    if (name) dock.runAction(name, { pane });
  },
  paneMenu: () => (!POPOUT ? panelMenu("browser", menuCtx) : null),
  attachShot: async (dataUrl, name) => {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
    if (!m) throw new Error("invalid screenshot data URL");
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    await attachFiles([new File([bytes], name, { type: m[1] || "image/png" })]);
  },
  onLeftAltSync: (down) => lensZoom?.setLeftAlt(down),
  onLensZoom: () => lensZoom?.noteExternalZoom(),
  onTabAudio: (id, playing, opts) => S.audioFocus?.onTabAudio(id, playing, opts),
  onTabMuted: (id, muted, opts) => S.audioFocus?.onTabMuted(id, muted, opts),
  onTabGone: (id) => S.audioFocus?.onTabGone(id),
  onAgentTabClosed: (id) => {
    if (S.watchAgent.tabClosed(id)) renderWatchAgent();
  }, // v2.4.1: the user closed the agent tab
  // v2.3: a pop-out's notice button brings the main window's Browser tab forward (BroadcastChannel; no focus-stealing HWND calls)
  focusMainBrowser: new URLSearchParams(location.search).has("popout") ? () => focusMainBrowserFromPopout() : null,
  // v1.2.34: the main desktop window shows a real docked page (v2.3: the ONLY browser engine; no live-picture fallback)
  native: IN_SHELL && typeof shellIpc.transformCallback === "function" && !new URLSearchParams(location.search).has("popout") ? {
    invoke: shellInvoke,
    listen: (fn) => shellInvoke("plugin:event|listen", { event: "browser-native-event", target: { kind: "Any" }, handler: shellIpc.transformCallback((e) => fn(e?.payload)) }),
  } : null,
});
// v1.2.24 Dockable planned.md Checklist & Editor stage panel.
const planPanel = createPlanPanel($("#view-plan"), {
  api, getProjectId: () => currentProjectId() || "",
  onData: (next) => {
    S.planned = next;
    renderWave();
    renderKpis();
    renderProtocol();
  },
  toast: (t, o) => toast(t, o), confirmBox: (o) => confirmBox(o), esc,
});
// v1.2.34 Dockable Sketchpad stage panel (wired to top-bar Sketchpad tab).
const sketchPanel = createSketchpadPanel($("#view-sketch"), {
  attach: (f) => { attach(f); }, toast: (t, o) => toast(t, o),
});
// v1.2.29 Start Work / Stop Work timers: ⏱ on the protocol row opens the panel (the start timer targets the open thread).
const workTimersUi = createWorkTimersUi($("#workTimers"), {
  api, apiDelete, pill: $("#wtPill"), toast: (t, o) => toast(t, o),
  getContext: () => ({ projectId: S.st?.activeProjectId || null, threadId: S.threadId || null }),
});
/** Open a web link in the built-in Browser tab (chat link menu, agent browsing). */
function openInBuiltinBrowser(url) { setTab("browser"); browserPanel.open(url); }
// ---- v2.11.0 Media Studio stage panel (MED-08): web/media_studio.js is fetched when the panel is first shown. These lines
// stand above createDock() because a saved layout can show the panel during the dock's very first drawing.
let mediaStudio = null; let mediaLoading = null; let mediaWanted = false;
/** One import for any number of quick opens. After a failed one the next click fetches the file under a new address. */
function loadMediaStudio(again = 0) {
  mediaLoading ||= import(again ? `./media_studio.js?again=${again}` : "./media_studio.js").then((m) => {
    mediaStudio = m.createMediaStudio($("#view-media"), {
      api, apiPatch, apiDelete, withToken, esc, toast: (t, o) => toast(t, o), confirmBox: (o) => confirmBox(o), promptText: (o) => promptText(o),
      getContext: () => studioCtx(), openInBrowser: (url) => (POPOUT ? openExternal(url) : openInBuiltinBrowser(url)), openExternal: (url) => openExternal(url), copyText: (t) => copyText(t, "the prompt"),
      askQueen: (text) => askQueenForShots(text), pickFiles: IN_SHELL ? (title) => shellInvoke("win_pick_files", { title }) : null,
    });
    if (mediaWanted) mediaStudio.show();
  }).catch((e) => {
    mediaLoading = null;
    const box = $("#view-media");
    box.innerHTML = `<div class="med-empty"><b>The Media Studio could not be loaded</b><span>${esc(e?.message || "")}</span><button type="button" class="btn sm">Try again</button></div>`;
    box.querySelector("button").onclick = () => { box.textContent = ""; loadMediaStudio(Date.now()); };
  });
  return mediaLoading;
}
function showMediaStudio(on) { mediaWanted = on; if (mediaStudio) { if (on) mediaStudio.show(); else mediaStudio.hide(); } else if (on) loadMediaStudio(); }
/** "Ask Queen to draft shots": an ordinary message in the open chat. */
async function askQueenForShots(text) {
  if (!S.threadId) throw new Error("Open a chat of this project first, then ask again.");
  await api(`/api/threads/${enc(S.threadId)}/message`, { text });
  toast("Sent to the Queen. Her shots show up here for import.", { ms: 3200 });
}
// ------------------------------------------------------------------ v1.1: pop-out window mode
// ?popout=<panelId> (opened by the shell's win_open_popout or window.open): this window shows ONLY that panel.
const POPOUT = (() => {
  try {
    const p = new URLSearchParams(location.search).get("popout");
    return PANEL_IDS.includes(p) ? p : null;
  } catch {
    return null;
  }
})();
if (POPOUT) { document.body.classList.add("popout"); $("#popoutTitle").textContent = PANEL_TITLES[POPOUT]; $("#popoutTitle").hidden = false; $("#btnRedock").hidden = false; document.title = `${PANEL_TITLES[POPOUT]} · Hivemind Desktop`; }

// ==== Dock and layout — one working copy here, saved shortly after the last change ====
// ------------------------------------------------------------------ v1.1: FlexLayout dock + layout profiles
S.layout = null; // client-side authoritative layout once loaded (persisted debounced to settings.layout)
const layoutNow = () => S.layout || defaultLayout();
let layoutSaveT = 0;
function commitLayout(next, { render = true, persist = true, profileChange = false } = {}) {
  // v1.2.3: profile-level writes (switch / save / rename / duplicate / delete / import / restore, editor Cancel) clear
  // the layout undo history, so Ctrl+Z can never undo across profiles or touch a saved profile.
  if (profileChange) dock.clearUndo();
  S.layout = next;
  if (render) dock.render();
  renderLockBtn();
  if (persist && !POPOUT) {
    clearTimeout(layoutSaveT);
    layoutSaveT = setTimeout(() => {
      layoutSaveT = 0;
      api("/api/settings", { layout: S.layout }).catch((e) => toast(`Layout not saved: ${e.message}`, { error: true }));
    }, 350);
  }
}
// v1.2.34: closing or reloading within the 350 ms above still saves the last panel move
addEventListener("pagehide", () => {
  if (!layoutSaveT) return;
  clearTimeout(layoutSaveT);
  layoutSaveT = 0;
  try { fetch("/api/settings", { method: "POST", keepalive: true, headers: { "content-type": "application/json", "x-hivemind-token": authToken() || "" }, body: JSON.stringify({ layout: S.layout }) }).catch(() => {}); } catch { /* window is gone */ }
});
let autoHide = null; // v1.2.34: set up at boot (afterDockRender may run before that)
let quickLaunch = null;
let dockDensity = null; // v1.2.30: created right after the dock (afterDockRender may run before that)
const dock = createDock($("#dock"), {
  store: $("#panelStore"), getLayout: layoutNow, commit: (l) => commitLayout(POPOUT ? l : forkAspectProfileOnEdit(layoutNow(), l, currentBucket()), { render: false }), // the dock re-renders itself; edits in another aspect ratio fork & remember independently
  fixedTree: POPOUT ? tabsNode([POPOUT]) : null,
  onVisibility: (id, on) => panelShown(id, on), onPopout: (id) => openPopout(id), onRedock: (id) => redock(id, { tell: true }),
  notify: (t) => toast(t, { ms: 2200 }),
  // v1.2.1: Commands attaches as one slim strip right above the chat box; Live Usage chips + toggle ride its header
  inlineSlot: { host: "chat", wrap: $("#cmdDock"), slot: $("#cmdSlot") },
  headExtras: { charts: $("#uHead"), models: $("#toolCooldowns") }, // v2.8.4: + image tools (HST-12)
  // v1.2.3 multi-chat panes ("chat:<threadId>") + top-bar tab reordering
  createPanel: (id) => createChatPane(id), titleOf: (id) => chatPaneTitle(id),
  onBarReorder: (bar, id, slot) => reorderStageTabs(bar, id, slot),
  onRender: () => afterDockRender(), // v1.2.3 Wave 2: per-pane zoom + Visual Layout Editor cards survive every re-render
});
// v1.2.30: LIVE USAGE / MODEL CONTROLS / PROTOCOL & WAVE / BEES pick normal -> compact -> ultrathin from what fits their
// pane (web/dock_density.js), so none of them ever shows an inner scrollbar or a half-clipped row.
dockDensity = createDockDensity({
  panels: Object.fromEntries(DENSITY_PANELS.map((id) => [id, document.querySelector(`.dpanel[data-panel="${id}"]`)])),
  contents: { charts: [$("#usage")], models: [$("#models")], protocol: [$("#waveBox"), $("#workTimers"), $("#studioRow")], bees: [$("#bees")] },
  // an opened ⏱ timer panel always shows (the ultrathin toolbar row has no room for it)
  // a card / chip drag owns #models: its density stays put until the drop (no reflow under the pointer)
  // Live Usage only folds into its ultrathin header-pill strip when even compact no longer fits AND it is wide enough
  // (> 220 px) for the header % chips to stay visible; otherwise keep the charts visible (scrolling vertically if needed).
  levels: {
    charts: () => {
      const el = document.querySelector('.dpanel[data-panel="charts"]');
      if (el?.dataset.ledgerOpen) { el.removeAttribute("data-wide-short"); return ["normal", "compact"]; } // v2.6.1: an opened Ledger always shows (scrolls in the body)
      const pane = el?.closest(".dock-pane");
      if (!pane) return null;
      const w = pane.clientWidth;
      // v1.3.35: side-by-side ("wide-short") exactly when the stacked compact charts would not fit the body. The old fixed
      // h < 170 predates the v1.3.12 module header, which left a ~12 px band where the stacked bars were clipped.
      el.toggleAttribute("data-wide-short", w >= 260 && stackedChartsOverflow(el));
      // v1.3.35: wide enough for the header % chips -> every level is allowed and dock_density keeps "compact" for as long
      // as it really fits. The old fixed h < 100 gate predates the module chrome and left a band where compact overflowed.
      return w > 220 ? null : ["normal", "compact"];
    },
    protocol: () => ($("#wtPanel")?.hidden === false ? ["normal", "compact"] : null),
    models: () => (modelDrag?.isDragging() ? [document.querySelector('.dpanel[data-panel="models"]')?.dataset.density || "normal"] : null),
  },
});
/** Would Live Usage's stacked compact layout overflow its pane body? (measured like dock_density's needOf, state restored) */
function stackedChartsOverflow(el) {
  const body = el.parentElement;
  if (!body) return false;
  const wasDensity = el.dataset.density;
  const wasWide = el.hasAttribute("data-wide-short");
  el.dataset.density = "compact";
  el.removeAttribute("data-wide-short");
  el.classList.add("dd-measure");
  const cs = getComputedStyle(body);
  const need = Math.ceil(el.offsetHeight + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0));
  const room = body.clientHeight;
  el.classList.remove("dd-measure");
  el.toggleAttribute("data-wide-short", wasWide);
  if (wasDensity === undefined) delete el.dataset.density; else el.dataset.density = wasDensity;
  return need + 1 > room;
}
function panelShown(id, on) {
  if (id === "arcade") { if (on) arcade.show(); else arcade.hide(); }
  if (id === "media") showMediaStudio(on);
  if (id === "board") {
    if (on) {
      board.setWorkers(S.st?.workers || []);
      studioTab.show();
      loadHivePlans();
    } else studioTab.hide();
  }
  if (on && id === "plan") loadPlanned();
  if (on && id === "diffs") loadDiffs();
  if (on && id === "scheduled") scheduled.refresh();
  if (id === "browser") browserPanel.setActive(on);
  if (on && id === "terminal") loadTerminal();
  if (on && id === "chat") {
    const at = readThreadScroll(S.threadId);
    if (!(at && restoreChatScroll(at))) scrollChat(true);
  } // v1.2.34: back where it was
  if (on && isChatPane(id)) renderChatPane(id, true);
  if (on && (id === "chat" || isChatPane(id))) readThreadsOnScreen(); // v1.3.29: back on a chat -> its badge clears
  syncTabs();
}
// v1.2.3 press-and-hold (500 ms) on a pane body picks the pane up and drags it (progress ring, 5 px slop).
if (!POPOUT) createHoldMove($("#dock"), { enabled: () => !layoutNow().locked && !dock.dragging, onStart: (id, e) => dock.startHeldDrag(id, e) });
function syncTabs() {
  $$(".tab").forEach((b) => b.classList.toggle("on", dock.isVisible(b.dataset.tab) && (b.dataset.tab === S.tab || !dock.isVisible(S.tab))));
  autoHide?.syncHoverMode(); // v1.3.12: Chat = old cursor hover for tucked sidebars, other tabs = strict edge strip
}

// Built-in style cards (Minimalist Gen 1 / Command Center Gen 2) also switch to their matching layout profile.
function switchProfile(name, { toastText } = {}) {
  if (!name || !profileNames(layoutNow()).includes(name)) return;
  const next = recordAspectProfile({ ...layoutNow(), active: name }, currentBucket(), name);
  commitLayout(next, { profileChange: true });
  if (toastText !== false) toast(toastText || `Layout: ${name}`, { ms: 1800 });
}
const currentBucket = () => aspectBucket(window.innerWidth, window.innerHeight);
let lastBucket = currentBucket();
let aspectT = 0;
/** v2.6.1 (BRW-11): a Browser video fills the monitor right now, so the window's shape says nothing about the layout. */
const screenFilled = () => Boolean(browserPanel.nativeState?.fullscreen);
function checkAspect({ initial = false } = {}) {
  if (!initial && screenFilled()) return; // leaving fullscreen resizes the window again, which looks again
  // v1.2.3: hysteresis (profile option autoSwitchMargin, default 8 %) so a window near a ratio boundary does not flip back and forth
  const b = initial ? currentBucket() : aspectBucketSticky(window.innerWidth, window.innerHeight, lastBucket, profileOptions(layoutNow()).autoSwitchMargin);
  if (b === lastBucket && !initial) return;
  lastBucket = b;
  const l = layoutNow();
  if (!l.autoSwitchByAspect || POPOUT) return;
  const name = profileForBucket(l, b);
  if (name === l.active) return;
  commitLayout({ ...l, active: name }, { profileChange: true });
  if (!initial) toast(`Layout: ${ASPECT_LABELS[b]} · ${name}`, { ms: 2000 });
}
if (!POPOUT) window.addEventListener("resize", () => { clearTimeout(aspectT); aspectT = setTimeout(() => checkAspect(), 200); });

// ---- Lock Layout padlock
function renderLockBtn() {
  const on = Boolean(layoutNow().locked);
  const b = $("#btnLock");
  b.classList.toggle("on", on);
  b.querySelector("use").setAttribute("href", on ? "#i-lock" : "#i-unlock");
  b.querySelector(".lbl").textContent = on ? "Locked" : "Unlocked";
  b.dataset.tip = on ? "Layout locked — drag handles hidden, splitters fixed. Click to unlock." : "Lock Layout — prevent accidental panel drags & splitter moves";
}
function setLocked(on) { commitLayout({ ...layoutNow(), locked: Boolean(on) }); toast(on ? "🔒 Layout locked" : "Layout unlocked — drag tabs to dock, drag splitters to resize", { ms: 1800 }); }
$("#btnLock").onclick = () => setLocked(!layoutNow().locked);

// ==== Layout menu — profiles, lock, closed panels, import and export ====
// ---- Layout menu: profiles, save / rename / delete, export / import, re-open closed panels
const layoutActions = {
  get layout() { return layoutNow(); },
  bucket: () => currentBucket(),
  switchProfile: (n) => switchProfile(n),
  saveAs(name) { const l = saveProfile(layoutNow(), name, dock.tree || activeTree(layoutNow())); commitLayout(recordAspectProfile(l, currentBucket(), l.active), { profileChange: true }); toast(`Saved layout profile '${l.active}'`); },
  rename(from, to) { commitLayout(renameProfile(layoutNow(), from, to), { profileChange: true }); toast(`Renamed to '${to.trim()}'`); },
  remove(name) { const builtin = isBuiltinProfile(name); commitLayout(deleteProfile(layoutNow(), name), { profileChange: true }); toast(builtin ? `'${name}' reset to its default` : `Deleted '${name}'`); },
  exportJson() {
    const text = exportProfiles(layoutNow(), profileNames(layoutNow()));
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "hivemind-layouts.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    navigator.clipboard?.writeText(text).catch(() => {});
    toast("Layout profiles exported (hivemind-layouts.json, also copied to the clipboard)");
  },
  importJson() { $("#layoutImport").click(); },
  setAuto(on) {
    commitLayout({ ...layoutNow(), autoSwitchByAspect: Boolean(on) });
    if (on) checkAspect({ initial: true });
  },
  setBucket(bucket, name) {
    commitLayout(recordAspectProfile(layoutNow(), bucket, name), { render: false });
    if (bucket === currentBucket() && layoutNow().autoSwitchByAspect) switchProfile(name, { toastText: false });
  },
  setLocked: (on) => setLocked(on),
  reopen: (id) => {
    if (layoutNow().locked) {
      toast("Unlock the layout to re-open panels");
      return;
    }
    dock.reopen(id);
  },
  // v1.2.3 Wave 2: profile actions, per-profile look, per-panel table, arrangement tree, zoom
  duplicate(name) { const l = duplicateProfile(layoutNow(), name); commitLayout(recordAspectProfile(l, currentBucket(), l.active), { profileChange: true }); toast(`Duplicated as '${l.active}'`); },
  renameBuiltin(from, to) { const l = renameBuiltinProfile(layoutNow(), from, to); commitLayout(l, { profileChange: true }); toast(`Saved '${from}' as '${to.trim()}' (the built-in stays available)`); },
  exportOne(name) {
    downloadText(exportProfiles(layoutNow(), [name]), `hivemind-layout-${name.replace(/[^\w.-]+/g, "_").slice(0, 40) || "profile"}.json`, "application/json");
    toast(`Exported '${name}'`);
  },
  restoreAll() {
    commitLayout(defaultLayout(), { profileChange: true });
    checkAspect({ initial: true });
    toast("All layout profiles restored to the defaults");
  },
  get opts() { return profileOptions(layoutNow()); },
  setOpts(patch) {
    return dock.apply({ kind: "setOpts", opts: patch }, { chip: null });
  }, // refused (with a notice) while locked
  setMargin(v) { return layoutActions.setOpts({ autoSwitchMargin: v }); },
  paneState: (id) => dock.paneState(id),
  isVisible: (id) => dock.isVisible(id),
  setPanelVisible(id, on) {
    const st = dock.paneState(id);
    if (on) {
      if (!st.inTree) layoutActions.reopen(id); else if (st.closed) dock.openPanel(id); else dock.activate(id);
    } else if (st.inTree && !st.closed) dock.dockPanel(id);
  },
  setCollapsed: (id, on) => dock.collapse(id, on),
  setRail: (id, rail) => dock.setRail(id, rail || null),
  setMin(id, axis, v) {
    const cur = profileOptions(layoutNow()).minSizes || {};
    const e = { ...(cur[id] || {}) };
    if (v) e[axis] = v; else delete e[axis];
    return layoutActions.setOpts({ minSizes: { ...cur, [id]: e } });
  },
  get tree() { return dock.tree; },
  moveChild: (path, delta) => dock.apply({ kind: "moveChild", path, delta }, { chip: "Reordered" }),
  mirror: () => dock.apply({ kind: "mirror" }),
  resetActive: () => resetLayout(),
  openEditor: () => openLayoutEditor(),
  resetZoom: () => resetPaneZoom(),
  getTopBarAutoHide: () => (POPOUT ? false : Boolean(topBarAutoHide?.enabled)),
  setTopBarAutoHide: (on) => topBarAutoHide?.setEnabled(on),
  getBrowserBarAutoHide: () => browserPanel.barAutoHide,
  setBrowserBarAutoHide: (on) => browserPanel.setBarAutoHide(on),
};
function downloadText(text, name, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
$("#layoutImport").onchange = async (e) => {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (!f) return;
  try {
    if (f.size > 1024 * 1024) throw new Error("layout file is larger than 1 MB");
    const { layout, imported } = importProfiles(layoutNow(), await f.text());
    commitLayout(layout, { profileChange: true }); toast(`Imported ${imported.length} layout profile(s): ${imported.join(", ")}`);
    if (settings.isOpen) settings.open("layout");
  } catch (err) { toast(err.message, { error: true }); }
};
function renderLayoutMenu() {
  const l = layoutNow();
  const tree = dock.tree;
  const closed = PANEL_IDS.filter((p) => !hasPanel(tree, p));
  $("#layoutMenu").innerHTML = `<div class="lm-head">LAYOUT PROFILES <span class="muted">${esc(ASPECT_LABELS[currentBucket()])}</span></div>`
    + profileNames(l).map((n) => `<button data-prof="${esc(n)}" class="${n === l.active ? "on" : ""}">${n === l.active ? "● " : ""}${esc(n)}${isBuiltinProfile(n) ? "" : ' <span class="muted">custom</span>'}</button>`).join("")
    + `<div class="lm-sep"></div><button data-lm="save">+ Save Profile…</button><button data-lm="manage">Manage profiles &amp; aspect auto-switch…</button><button data-lm="export">Export JSON</button><button data-lm="import">Import JSON…</button>`
    + `<button data-lm="auto">${l.autoSwitchByAspect ? "☑" : "☐"} Auto-switch by aspect ratio</button><button data-lm="lock">${l.locked ? "🔓 Unlock layout" : "🔒 Lock layout"}</button>`
    + `<button data-lm="editor">✎ Visual Layout Editor${hintFor("layout.editor")}</button>`
    + (closed.length ? `<div class="lm-sep"></div><div class="lm-head">RE-OPEN PANEL</div>${closed.map((p) => `<button data-reopen="${p}">+ ${esc(PANEL_TITLES[p])}</button>`).join("")}` : "")
    + stageMenuHtml(tree)
    + `<div class="lm-sep"></div><button data-lm="keybinds">⌨ Keybinds…</button><button data-lm="exit" class="lm-exit">⏻ Exit Hivemind Desktop${hintFor("hive.quit")}</button>`;
}
const hintFor = (action) => {
  const k = shortcutFor(keybindRows, action);
  return k ? ` <kbd class="lm-kbd">${esc(prettyShortcut(k))}</kbd>` : "";
};
// v1.2.1: the merged center stage has no inner tab bar (the top-bar tabs switch it), so its panels are split out /
// popped out from here — or dragged straight out of the top-bar tabs.
function stageMenuHtml(tree) {
  const merged = STAGE_PANELS.filter((p) => {
    const f = findTabs(tree, p);
    return f && isMergedStage(f.node);
  });
  if (!merged.length) return "";
  return `<div class="lm-sep"></div><div class="lm-head">CENTER STAGE <span class="muted">or drag a top tab out</span></div>`
    + merged.map((p) => `<div class="lm-row"><span>${esc(PANEL_TITLES[p])}</span><button data-split="${p}" data-tip="Split ${esc(PANEL_TITLES[p])} out into its own pane (right of the stage)">Split ⇥</button><button data-pop="${p}" data-tip="Pop ${esc(PANEL_TITLES[p])} out into its own window">↗</button></div>`).join("");
}
// v2.3 (MNU-07): a top-bar dropdown that would reach over a live, playing Browser page opens through the mirrored DOM
// menu engine (createContextMenu + overlay mirror) at the same spot instead of being pushed sideways or freezing video.
function mirrorTopMenu(m, items) {
  if (!m || m.hidden || !OVERLAY_MENU_SUPPORTED()) return false;
  const live = browserPanel.liveStageInfo?.();
  const s = live?.rect;
  if (!s) return false;
  const r = m.getBoundingClientRect();
  if (!(r.left < s.right && r.right > s.left && r.top < s.bottom && r.bottom > s.top)) return false;
  m.hidden = true;
  return ctxMenu.open(items, Math.round(r.left), Math.round(r.top));
}
const shortcutHint = (action) => {
  const k = shortcutFor(keybindRows, action);
  return k ? prettyShortcut(k) : undefined;
};
/** The Layout menu as flat menu items (same actions as the rich #layoutMenu, for the mirrored engine). */
function layoutMenuItems() {
  const l = layoutNow();
  const tree = dock.tree;
  const closed = PANEL_IDS.filter((p) => !hasPanel(tree, p));
  const merged = STAGE_PANELS.filter((p) => {
    const f = findTabs(tree, p);
    return f && isMergedStage(f.node);
  });
  return [
    { label: `Layout profiles · ${ASPECT_LABELS[currentBucket()]}`, disabled: true },
    ...profileNames(l).map((n) => ({ label: `${n}${isBuiltinProfile(n) ? "" : " (custom)"}`, checked: n === l.active, action: () => runLayoutMenu({ prof: n }) })),
    "-",
    { label: "Save Profile…", icon: "+", action: () => runLayoutMenu({ lm: "save" }) },
    { label: "Manage profiles & aspect auto-switch…", action: () => runLayoutMenu({ lm: "manage" }) },
    { label: "Export JSON", action: () => runLayoutMenu({ lm: "export" }) },
    { label: "Import JSON…", action: () => runLayoutMenu({ lm: "import" }) },
    { label: "Auto-switch by aspect ratio", checked: Boolean(l.autoSwitchByAspect), action: () => runLayoutMenu({ lm: "auto" }) },
    { label: l.locked ? "Unlock layout" : "Lock layout", icon: l.locked ? "🔓" : "🔒", action: () => runLayoutMenu({ lm: "lock" }) },
    { label: "Visual Layout Editor", icon: "✎", hint: shortcutHint("layout.editor"), action: () => runLayoutMenu({ lm: "editor" }) },
    ...(closed.length ? ["-", { label: "Re-open panel", icon: "+", submenu: closed.map((p) => ({ label: PANEL_TITLES[p], action: () => runLayoutMenu({ reopen: p }) })) }] : []),
    ...(merged.length ? [{ label: "Center stage", icon: "⇥", submenu: merged.map((p) => ({ label: PANEL_TITLES[p], submenu: [
      { label: "Split out into its own pane", icon: "⇥", action: () => runLayoutMenu({ split: p }) },
      { label: "Pop out into its own window", icon: "↗", action: () => runLayoutMenu({ pop: p }) },
    ] })) }] : []),
    "-",
    { label: "Keybinds…", icon: "⌨", action: () => runLayoutMenu({ lm: "keybinds" }) },
    { label: "Exit Hivemind Desktop", icon: "⏻", danger: true, hint: shortcutHint("hive.quit"), action: () => runLayoutMenu({ lm: "exit" }) },
  ];
}
$("#btnLayout").onclick = (e) => {
  e.stopPropagation();
  const m = $("#layoutMenu");
  if (m.hidden) renderLayoutMenu();
  m.hidden = !m.hidden;
  if (!m.hidden) mirrorTopMenu(m, layoutMenuItems());
};
$("#layoutMenu").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  $("#layoutMenu").hidden = true;
  runLayoutMenu(b.dataset);
});
function runLayoutMenu(ds) {
  if (ds.prof) return switchProfile(ds.prof);
  if (ds.reopen) return layoutActions.reopen(ds.reopen);
  if (ds.split) {
    const id = ds.split;
    const f = findTabs(dock.tree, id);
    const other = f?.node.panels.find((x) => x !== id);
    if (other && dock.move(id, other, "right")) toast(`${PANEL_TITLES[id]} split out into its own pane`, { ms: 1800 });
    return;
  }
  if (ds.pop) return openPopout(ds.pop);
  const k = ds.lm;
  if (k === "save") promptName("Save layout profile", "", (n) => layoutActions.saveAs(n));
  else if (k === "manage") settings.open("layout");
  else if (k === "export") layoutActions.exportJson();
  else if (k === "import") layoutActions.importJson();
  else if (k === "auto") layoutActions.setAuto(!layoutNow().autoSwitchByAspect);
  else if (k === "lock") setLocked(!layoutNow().locked);
  else if (k === "editor") toggleLayoutEditor();
  else if (k === "keybinds") settings.open("keybinds");
  else if (k === "exit") quitApp();
}
document.addEventListener("click", (e) => {
  if (!e.target.closest("#layoutMenu") && !e.target.closest("#btnLayout")) $("#layoutMenu").hidden = true;
});
function promptName(title, value, done) {
  // v1.2.26 audit R2: shared modal() (Escape / backdrop / Tab trap / focus restore)
  const { back, form: f, close } = modal(`<form class="modal small"><h3>${esc(title)}</h3><label class="field">Profile name<input name="n" required maxlength="48" value="${esc(value)}" placeholder="e.g. Ultrawide Review"></label>
    <div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">Save</button></div></form>`);
  f.n.focus();
  f.n.select();
  back.querySelector("[data-x]").onclick = close;
  f.onsubmit = (ev) => {
    ev.preventDefault();
    try {
      done(f.n.value);
      close();
    } catch (err) {
      back.querySelector("[data-msg]").textContent = err.message;
    }
  };
}

// ==== Pop-out windows — open one, stay in touch, take the panel back ====
// ---- Pop-out multi-monitor windows (re-dock automatically when the pop-out closes)
const popChannel = typeof BroadcastChannel === "function" ? new BroadcastChannel("hmd-popout") : null;
const popSeen = new Map();
const popWins = new Map();
let popWatch = 0;
function openPopout(id) {
  const ipc = window.__TAURI_INTERNALS__;
  if (dock.isPopped(id) && popWins.get(id) && !popWins.get(id).closed) {
    popWins.get(id).focus();
    return;
  }
  if (ipc?.invoke) {
    ipc.invoke("win_open_popout", { panelId: id, title: PANEL_TITLES[id] }).catch((e) => { toast(`Pop-out: ${e}`, { error: true }); redock(id); });
  } else {
    const w = window.open(`/?popout=${encodeURIComponent(id)}#token=${encodeURIComponent(authToken() || "")}`, `hmd_popout_${id}`, "popup=yes,width=760,height=560");
    if (!w) {
      toast("Pop-out blocked by the browser", { error: true });
      return;
    }
    popWins.set(id, w);
  }
  popSeen.set(id, Date.now() + 12_000); // grace period while the window loads
  dock.setPopped(id, true);
  toast(`${PANEL_TITLES[id]} popped out — close that window (or click the placeholder) to re-dock`, { ms: 2600 });
  if (!popWatch) popWatch = setInterval(watchPopouts, 1000);
}
function redock(id, { tell = false } = {}) {
  if (!dock.isPopped(id)) return;
  if (tell) {
    popChannel?.postMessage({ type: "redock", panel: id });
    try { popWins.get(id)?.close(); } catch { /* gone */ }
  }
  popWins.delete(id);
  popSeen.delete(id);
  dock.setPopped(id, false);
  if (!dock.popped().length) {
    clearInterval(popWatch);
    popWatch = 0;
  }
}
function watchPopouts() {
  for (const id of dock.popped()) {
    // A pop-out reports in every 2 seconds. After 8 silent seconds it counts as gone, so a crashed window gives its panel back.
    if (popWins.get(id)?.closed || Date.now() - (popSeen.get(id) || 0) > 8000) redock(id);
  }
}
/** v2.3 (BRW-03): a popped-out Browser panel asks the main window to show its native signed-in Browser. */
function focusMainBrowserFromPopout() {
  popChannel?.postMessage({ type: "focus_browser", panel: POPOUT || "browser" });
}
if (popChannel) popChannel.onmessage = (ev) => {
  const d = ev.data || {};
  if (!PANEL_IDS.includes(d.panel)) return;
  if (POPOUT) {
    if (d.type === "redock" && d.panel === POPOUT) closeSelf();
    return;
  }
  if (d.type === "focus_browser") { if (dock.isPopped("browser")) redockBrowserForMain(); else setTab("browser"); try { window.focus(); } catch { /* the OS decides */ } return; }
  if (d.type === "hello" || d.type === "alive") {
    popSeen.set(d.panel, Date.now());
    if (!dock.isPopped(d.panel)) dock.setPopped(d.panel, true);
    if (!popWatch) popWatch = setInterval(watchPopouts, 1000);
  }
  if (d.type === "bye") redock(d.panel);
};
/** The Browser panel itself was popped out: bring it home so the native page can show in the main window. */
function redockBrowserForMain() {
  popChannel?.postMessage({ type: "redock", panel: "browser" });
  redock("browser");
  setTab("browser");
}
function closeSelf() {
  popChannel?.postMessage({ type: "bye", panel: POPOUT });
  const ipc = window.__TAURI_INTERNALS__;
  if (ipc?.invoke) ipc.invoke("win_close").catch(() => window.close()); else window.close();
}
if (POPOUT) {
  popChannel?.postMessage({ type: "hello", panel: POPOUT });
  setInterval(() => popChannel?.postMessage({ type: "alive", panel: POPOUT }), 2000);
  window.addEventListener("pagehide", () => popChannel?.postMessage({ type: "bye", panel: POPOUT }));
  $("#btnRedock").onclick = () => closeSelf();
}

// ------------------------------------------------------------------ v1.1: seasonal weather + critters swapper
const ALLOW_SEASONS = !POPOUT || POPOUT === "chat";
const seasons = createSeasons($("#seasons"), {
  initial: ALLOW_SEASONS ? (isSeason(localStorage.getItem("hmd_season")) ? localStorage.getItem("hmd_season") : "off") : "off",
  onChange: (m) => {
    renderSeasonBtn(m);
    try { localStorage.setItem("hmd_season", m); } catch { /* storage blocked */ }
  },
});
function renderSeasonBtn(m = seasons.mode) {
  const b = $("#btnSeason");
  b.dataset.season = m;
  b.classList.toggle("on", m !== "off");
  b.querySelector(".sico").textContent = SEASON_ICON[m];
  b.querySelector(".lbl").textContent = SEASON_LABEL[m];
  b.dataset.tip = SEASON_TIP[m];
}
function setSeason(m, { persist = true } = {}) {
  seasons.set(m);
  if (persist) persistAppearance({ season: seasons.mode });
}
$("#btnSeason").onclick = () => {
  seasons.cycle();
  persistAppearance({ season: seasons.mode });
};

// ==== Look — colors and backgrounds, Settings, the tour and the first setup ====
// ------------------------------------------------------------------ v1.1: appearance (live CSS variables, debounced save)
let appearance = withDefaults(null);
let appearanceSaveT = 0;
let appearancePatch = {};
function persistAppearance(patch) {
  appearance = withDefaults({ ...appearance, ...patch });
  applyAppearance(appearance);
  rerenderColored();
  if ("scale" in patch || "font" in patch || "density" in patch) dockDensity?.schedule();
  if ("windowEffect" in patch) applyWindowEffect(appearance.windowEffect);
  if ("cliIcons" in patch) {
    renderSidebar();
    renderChat();
  } // v1.2.4 custom CLI chat icons
  Object.assign(appearancePatch, patch);
  clearTimeout(appearanceSaveT);
  appearanceSaveT = setTimeout(async () => {
    // Taken and emptied before the wait: a change made during the save starts a new patch and is saved after it.
    const p = appearancePatch;
    appearancePatch = {};
    try {
      const s = await api("/api/settings", { appearance: p });
      if (S.st) S.st.settings = s;
    } catch (e) {
      toast(`Appearance not saved: ${e.message}`, { error: true });
    }
  }, 300);
}
function rerenderColored() {
  renderCharts();
  renderModels();
  renderBees();
  commandsStrip.render();
}
const customizer = {
  get appearance() { return appearance; },
  set: (patch) => persistAppearance(patch),
  setSeason: (m) => setSeason(m),
  async uploadBackground(file) {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) throw new Error("Background image is larger than 8 MB");
    if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type))
      throw new Error("Background must be a PNG, JPEG, WebP or GIF image");
    const dataUrl = await new Promise((r, j) => {
      const fr = new FileReader();
      fr.onload = () => r(fr.result);
      fr.onerror = () => j(new Error("could not read the file"));
      fr.readAsDataURL(file);
    });
    const res = await api("/api/appearance/background", { dataUrl });
    appearance = withDefaults({ ...appearance, bgImage: res.appearance.bgImage, surface: res.appearance.surface });
    applyAppearance(appearance);
  },
  async clearBackground() {
    const res = await api("/api/appearance/background", { clear: true });
    appearance = withDefaults({ ...appearance, bgImage: null, surface: res.appearance.surface });
    applyAppearance(appearance);
  },
};

// v1.2.30 global / per-panel backgrounds + folder slideshow (callbacks only; nothing runs until the first state load)
const backgrounds = createBackgrounds({
  api, withToken, toast,
  getSettings: () => S.st?.settings || {},
  onSettings: (s) => { if (S.st) S.st.settings = s; },
  pickFolder: IN_SHELL ? (title) => shellInvoke("win_pick_folder", { title }) : null,
  pickImageOrFolder: IN_SHELL ? (title) => shellInvoke("win_pick_image_or_folder", { title }) : null,
  openSettings: ({ focus } = {}) => settings.open("appearance", { bgFocus: focus || "global" }),
  getAppearance: () => appearance, setAppearance: (patch) => persistAppearance(patch),
  uploadGlobalImage: (file) => customizer.uploadBackground(file),
  // v1.2.30 Chat -> Project -> Global: which chat / project a chat pane shows ("chat" = main, "chat:<id>" = extra pane)
  getChatContext: (paneId) => {
    const tid = paneId === "chat" ? (S.newChatReady ? null : S.threadId) : threadOfPane(paneId);
    const th = tid ? (S.st?.threads || []).find((x) => x.id === tid) || null : null;
    const projectId = th ? th.projectId || null : paneId === "chat" ? currentProjectId() : null; // v2.3 CTX-02
    return { threadId: th?.id || null, threadTitle: th?.title || "", projectId, projectName: (S.st?.projects || []).find((x) => x.id === projectId)?.name || "" };
  },
  getProjects: () => (S.st?.projects || []).map((x) => ({ id: x.id, name: x.name })),
});
const settings = createSettings({
  dismissHosted: () => dismissHostedModal(),
  backgrounds,
  getState: () => S.st || {}, getProviders: () => S.prov || {},
  applyStyle: (style, palette) => applyStyle(style, palette), onSaved: () => {
    refreshAll();
    voice.refresh();
  },
  // v1.2.7: Codex / Claude Code are pure skins over the Minimalist layout: they leave the user's layout alone and only
  // step off the Command Center layout profile when switching away from it.
  onStylePicked: (style) => {
    if (style === "command" || style === "minimal")
      switchProfile(style === "command" ? "Command Center Gen 2" : "Minimalist Gen 1", { toastText: false });
    else if (layoutNow().active === "Command Center Gen 2") switchProfile("Minimalist Gen 1", { toastText: false });
  },
  customizer, layout: layoutActions, onExtensions: (snap) => applyExtensions(snap),
  // v1.2.3 Wave 2: Keybinds page + Window, Tray & Startup
  keybinds: { getRows: () => keybindRows, setRows: (rows) => setKeybinds(rows) },
  windowCtl: { inShell: () => IN_SHELL, setFlag: (k, v) => setWindowFlag(k, v), getStartWithWindows: () => (IN_SHELL ? shellInvoke("win_get_start_with_windows") : Promise.resolve(false)), quit: () => quitApp() },
  // v1.2.3 Wave 3: "Replay Quick Tour" button (Settings › Window, Tray & Startup)
  tour: { replay: () => replayTour() },
  // v1.3.18: "Run First-Time Setup" button (Options › General › Window & Tray)
  setup: { run: () => runFirstSetup() },
  // v1.2.8 Live Folder Sync: native folder picker for the watched CLI folders (desktop app only)
  pickFolder: IN_SHELL ? (title) => pickSyncFolder(title) : null,
  onUpdateStatus: (s) => renderUpdatePill(s), // v1.2.5 GitHub Releases check
  onInstallUpdate: () => updateUi.start(), // v1.2.34 one-click update
  onUpdateModels: () => updateModels(), // v1.2.28 one-click "Update Models"
  confirmBox: (o) => confirmBox(o),
});

// ------------------------------------------------------------------ v1.2.3 Wave 3: Welcome card + Quick Tour
// Opens once on first launch (settings.tourCompleted === false); replay any time from Settings or Ctrl+K.
async function markTourCompleted() {
  if (S.st?.settings?.tourCompleted === true) return;
  try { const s = await api("/api/settings", { tourCompleted: true }); if (S.st) S.st.settings = s; } catch { /* offline: it simply shows again next launch */ }
}
const quickTour = createQuickTour({ onDone: () => { markTourCompleted(); } });
function replayTour() {
  if (settings.isOpen) settings.close();
  quickTour.open();
}

// ------------------------------------------------------------------ v1.3.18 First-Time Launch / Quick Setup
// In-app overlay (unified host surface). Opens on a fresh install (settings.onboarding.completed === false), never on an
// upgrade; re-run any time from Options › General. Saving updates the live UI at once, then the Quick Tour may follow.
const firstSetup = createFirstLaunchSetup({
  api, toast,
  cliIcon: (id) => cliBadgeHtml(cliIconKey(id), appearance?.cliIcons || null, { size: 22, title: "" }),
  onBrowserImport: () => {
    firstSetup.close();
    settings.open("browser_import");
  },
  onApplied: (out) => {
    if (S.st && out?.settings) S.st.settings = out.settings;
    if (S.st && out?.protocol) S.st.protocol = out.protocol;
    if (out?.settings) applyStyle(out.settings.style, out.settings.palette);
    renderProtocol();
    refreshAll();
    if (shouldAutoOpenTour({ settings: S.st?.settings, search: location.search, skip: Boolean(window.__HMD_SKIP_TOUR__), popout: Boolean(POPOUT) })) {
      markTourCompleted();
      if (!quickTour.isOpen && $("#modalBack").hidden) quickTour.open();
    }
  },
});
function runFirstSetup() {
  if (settings.isOpen) settings.close();
  if (quickTour.isOpen) quickTour.close();
  firstSetup.open();
}

// ------------------------------------------------------------------ v1.2 extensions (skills autocomplete + plugin themes)
// Enabled HMD UI plugins with a stylesheet get one <link data-hmd-plugin> each; disabling / uninstalling removes it.
function applyExtensions(snap) {
  if (!snap) return;
  S.ext = snap;
  syncPluginStyles(document, snap.plugins || [], (id, v) => withToken(`/api/extensions/plugins/${encodeURIComponent(id)}/style.css?v=${encodeURIComponent(v || "")}`));
}
async function loadExtensions() {
  try { applyExtensions(await api("/api/extensions")); } catch { /* offline: keep the last snapshot */ }
}

// ==== Style switch and tooltips ====
/** v1.2.7: the 4 style presets (same list as server/appearance.mjs STYLES). */
const STYLE_IDS = ["minimal", "command", "codex", "claude"];
function applyStyle(style, palette) {
  const b = document.body;
  const styleChanged = b.dataset.style !== style;
  b.dataset.style = STYLE_IDS.includes(style) ? style : "minimal";
  b.dataset.palette = palette || "obsidian";
  if (styleChanged) {
    renderKpis();
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
}

// ------------------------------------------------------------------ tooltips (v1.2: instant, 0 ms)
// Shown on the same pointerover that enters a [data-tip] element, hidden the moment the pointer leaves it, clicks,
// scrolls or the window blurs. Clamped to the viewport on both edges.
{
  const tip = $("#tooltip");
  let cur = null;
  const hide = () => {
    tip.hidden = true;
    tip.style.visibility = "";
    tip.classList.remove("tip-pill");
    tip.style.maxHeight = "";
    cur = null;
  };
  const show = (el) => {
    cur = el;
    const isBrChrome = Boolean(el.closest(".br-edge, .br-bar, .br-tabs, .br-mid-split, .br-edge-splitter"));
    const brStage = document.getElementById("browserStage");
    const stageBox = brStage && brStage.offsetParent ? brStage.getBoundingClientRect() : null;
    const liveStage = Boolean(stageBox && stageBox.width > 10 && stageBox.height > 10);
    const isTopbarOverBrowser = Boolean(liveStage && el.closest(".topbar"));
    const pill = isBrChrome || isTopbarOverBrowser;

    // Zero stale-position frame: move offscreen & measure invisibly before revealing.
    const z = cssZoom(tip) || 1;
    tip.style.visibility = "hidden";
    tip.style.top = "-9999px";
    tip.style.left = "-9999px";
    tip.style.maxHeight = "";
    tip.classList.toggle("tip-pill", pill);
    tip.textContent = el.dataset.tip;
    tip.hidden = false;

    const r = el.getBoundingClientRect();
    // v2.10.3 (MNU-12): text too tall for both sides is cut at the roomier side, so the tooltip never covers the control.
    const room = Math.max(r.top, window.innerHeight - r.bottom) - 16 * z;
    // No room on either side (a very tall control): at least the window is the limit.
    if (!pill) tip.style.maxHeight = `${Math.floor((room >= 24 * z ? room : Math.max(24 * z, window.innerHeight - 16 * z)) / z)}px`;
    const tr = tip.getBoundingClientRect(); // measured after wrapping: the CSS max-width is already in effect
    let x = r.left + r.width / 2 - tr.width / 2;
    x = Math.max(8 * z, Math.min(window.innerWidth - tr.width - 8 * z, x));
    let y = r.bottom + 8 * z;

    if (isBrChrome) {
      // Strictly above the Browser bar button / splitter (never covering the button or WebView2 stage below)
      y = r.top - tr.height - 6 * z;
      if (y < 2 * z) y = Math.max(0, r.top - tr.height - 4 * z);
      if (liveStage && y + tr.height > stageBox.top - 2 * z) {
        y = Math.max(2 * z, stageBox.top - tr.height - 2 * z);
      }
    } else if (isTopbarOverBrowser) {
      // Keep .topbar tooltips strictly below the row when there is room above .br-stage;
      // if the Browser bar is collapsed right up against .topbar, park the pill in the empty
      // .topbar margin OUTSIDE the entire hovered button cluster so it NEVER covers any button.
      if (y + tr.height > stageBox.top - 2 * z) {
        if (r.bottom + 4 * z + tr.height <= stageBox.top - 2 * z) {
          y = r.bottom + 4 * z;
        } else {
          y = Math.max(2 * z, Math.min(stageBox.top - tr.height - 2 * z, Math.round(r.top + (r.height - tr.height) / 2)));
          const grp = el.closest(".tabs, .win, .brand") || el;
          const gr = grp.getBoundingClientRect();
          const leftRoom = gr.left - 12 * z;
          const rightRoom = window.innerWidth - gr.right - 12 * z;
          const preferLeft = (r.left + r.width / 2) < (gr.left + gr.width / 2);
          if (preferLeft && leftRoom >= tr.width) x = gr.left - tr.width - 10 * z;
          else if (rightRoom >= tr.width) x = gr.right + 10 * z;
          else if (leftRoom >= tr.width) x = gr.left - tr.width - 10 * z;
          else if (r.left - 8 * z >= tr.width + 8 * z) x = r.left - tr.width - 8 * z;
          else if (window.innerWidth - r.right - 8 * z >= tr.width + 8 * z) x = r.right + 8 * z;
        }
      }
    } else if (y + tr.height > window.innerHeight - 8 * z) {
      y = r.top - tr.height - 8 * z;
    }

    // Final safety guard: keep tooltip clear of a live .br-stage from sidebars or neighboring chrome
    if (liveStage && !isBrChrome && x < stageBox.right && x + tr.width > stageBox.left && y < stageBox.bottom && y + tr.height > stageBox.top) {
      if (r.right <= stageBox.left + 4 * z && stageBox.left - tr.width - 6 * z >= 4 * z) {
        x = stageBox.left - tr.width - 6 * z;
      } else if (r.left >= stageBox.right - 4 * z && stageBox.right + 6 * z + tr.width <= window.innerWidth - 4 * z) {
        x = stageBox.right + 6 * z;
      } else if (stageBox.top - tr.height - 4 * z >= 2 * z) {
        y = stageBox.top - tr.height - 4 * z;
      }
    }

    const minTop = (pill ? 2 : 4) * z;
    x = Math.max(0, Math.min(window.innerWidth - tr.width, x));
    y = Math.max(minTop, Math.min(window.innerHeight - tr.height, y));
    tip.style.left = `${Math.floor(x / z)}px`;
    tip.style.top = `${Math.floor(y / z)}px`;
    tip.style.visibility = "";
  };
  document.addEventListener("pointerover", (e) => {
    const el = e.target.closest?.("[data-tip]");
    if (el === cur) return;
    if (!el || !el.dataset.tip) {
      hide();
      return;
    }
    show(el);
  });
  document.addEventListener("pointerout", (e) => { if (cur && !cur.contains(e.relatedTarget)) hide(); });
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("click", hide, true);
  document.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}
observeShape($(".topbar")); // v1.2: responsive top bar (data-narrow / data-tight)

// ==== Tabs and top bar — which stage panel is in front, and the buttons on the right ====
// Top-bar tabs show a center-stage panel wherever it is docked (active tab of its stack, or re-opened if closed).
function setTab(tab) {
  if (!STAGE_PANELS.includes(tab)) tab = "chat";
  const prev = S.tab;
  S.tab = tab;
  localStorage.setItem("hmd_tab", tab);
  document.body.dataset.tab = tab;
  const wasVisible = dock.isVisible(tab);
  dock.activateStage(tab);
  const view = $(`#view-${tab}`);
  if (view) {
    view.classList.remove("enter");
    if (prev !== tab && !wasVisible) {
      // Reading the width makes the browser apply the removed class first. Without it the animation would not start again.
      void view.offsetWidth;
      view.classList.add("enter");
    }
  }
  if (prev !== tab && document.body.dataset.style === "command") {
    const silk = $("#silk");
    silk.classList.remove("run");
    void silk.offsetWidth;
    silk.classList.add("run");
  }
  if (wasVisible && tab === "diffs") loadDiffs();
  if (wasVisible && tab === "terminal") loadTerminal();
  if (tab === "sketch" && prev !== tab) sketchPanel.focus(); // v1.3.31: Ctrl+V right after opening pastes into the Sketchpad
  syncTabs();
}
$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest(".tab");
  if (b && !dock.justDragged()) setTab(b.dataset.tab);
});
// v1.2.1: the top-bar tabs are the single stage switcher AND drag handles — drag one out to dock that panel anywhere.
$("#tabs").addEventListener("pointerdown", (e) => { const b = e.target.closest(".tab"); if (b && !POPOUT) dock.beginDrag(b.dataset.tab, e, b); });
// v1.2.3: drag a top-bar tab sideways inside the bar to reorder it (3 px insertion marker); the order is remembered.
const STAGE_ORDER_KEY = "hmd_stage_order";
function reorderStageTabs(bar, id, slot) {
  const tabs = [...bar.querySelectorAll("[data-tab]")].filter((t) => !t.hidden);
  const me = tabs.find((t) => t.dataset.tab === id);
  if (!me) return;
  const ref = tabs[slot];
  if (ref === me || tabs[slot - 1] === me) return;
  if (ref) bar.insertBefore(me, ref); else tabs[tabs.length - 1].after(me);
  try {
    localStorage.setItem(STAGE_ORDER_KEY, JSON.stringify([...bar.querySelectorAll("[data-tab]")].map((t) => t.dataset.tab)));
  } catch { /* storage blocked */ }
}
(function restoreStageOrder() {
  let order = []; try { order = JSON.parse(localStorage.getItem(STAGE_ORDER_KEY) || "[]"); } catch { /* corrupt */ }
  const bar = $("#tabs");
  const tabs = [...bar.querySelectorAll("[data-tab]")];
  const last = tabs[tabs.length - 1];
  if (!Array.isArray(order) || !last) return;
  let anchor = null;
  for (const id of order) { const b = tabs.find((t) => t.dataset.tab === id); if (!b) continue; if (anchor) anchor.after(b); else bar.insertBefore(b, tabs[0]); anchor = b; }
})();
$("#silk").addEventListener("animationend", () => $("#silk").classList.remove("run"));

// ------------------------------------------------------------------ top-bar icons
$("#metricsOn").onclick = () => $("#btnMetrics").click();
$("#btnMetrics").onclick = async () => {
  const on = !(S.st?.metricsEnabled);
  metricsUserToggle = on; // an explicit ON always brings the panel back (even if it was closed by hand earlier)
  try { const snap = await api("/api/metrics/toggle", { enabled: on }); S.st.metricsEnabled = snap.enabled; applyMetrics(snap); } catch (e) { toast(e.message, { error: true }); }
};
$("#btnSync").onclick = async () => {
  try { const r = await api("/api/sync-antigravity", { enabled: !S.st?.settings?.syncAntigravity }); toast(r.syncAntigravity ? "Sync Antigravity ON — sharing protocol & board" : "Sync Antigravity OFF — standalone"); await refreshState(); } catch (e) { toast(e.message, { error: true }); }
};
// v1.2.30: re-entrancy guard + a hard 12 s bound (AbortController) + finally -> the button can never stay stuck gold
createRefreshButton($("#btnRefresh"), {
  // v2.10.0 (TEL-01): the usage is read once here; "discovery" then only rescans the CLIs. The returned text replaces the "refreshed" toast.
  run: async (signal) => { const t = await api("/api/telemetry/refresh", {}, { signal }); await refreshProviders("discovery"); await refreshState(); return signInToastText(t?.live); },
  toast,
});
// v1.2.28 one-click "Update Models" (Model Controls header + Settings › CLI Paths & Local Models). Hoisted function
// declaration (TDZ-safe: the eager createSettings() above only stores a callback that calls it on a click).
let modelsRefreshing = false;
const announcedModelNotices = new Set(); // v2.5.0: "<kind>:<seat>:<model>" notices already toasted in this window
async function updateModels() {
  if (modelsRefreshing) return;
  modelsRefreshing = true;
  for (const b of $$("[data-models-refresh]")) {
    b.disabled = true;
    b.setAttribute("aria-busy", "true");
  }
  try {
    const r = await api("/api/models/refresh", {});
    await refreshState(); await refreshProviders();
    toast(modelsRefreshToast(r, longName), { ms: 4200 });
  } catch (e) { toast(`Models not updated: ${e.message}`, { error: true }); }
  finally {
    modelsRefreshing = false;
    for (const b of $$("[data-models-refresh]")) {
      b.disabled = false;
      b.removeAttribute("aria-busy");
    }
  }
}
$("#btnModelsRefresh").onclick = () => updateModels();
$("#btnSettings").onclick = () => settings.open("appearance");
$("#btnExtensions").onclick = () => settings.open("extensions");

// Frameless window controls: native Tauri IPC commands inside the desktop shell, hidden in a normal browser.
{
  const ipc = window.__TAURI_INTERNALS__;
  const tauriWin = window.__TAURI__?.window?.getCurrentWindow?.() || null;
  const act = ipc?.invoke
    ? (k) => ipc.invoke(k === "min" ? "win_minimize" : k === "max" ? "win_toggle_maximize" : "win_close").catch((e) => toast(`Window: ${e}`, { error: true }))
    : tauriWin ? (k) => (k === "min" ? tauriWin.minimize() : k === "max" ? tauriWin.toggleMaximize() : tauriWin.close()) : null;
  if (act) {
    document.body.classList.add("tauri");
    $("#winctl").hidden = false;
    $("#winctl").addEventListener("click", (e) => {
      const k = e.target.closest("[data-win]")?.dataset.win;
      if (k) act(k);
    });
  }
}

// ==== Sidebar — projects and chats in one list ====
// v1.2.18: ONE merged "Projects & Threads" list (web/sidebar_tree.js builds the model): project folders with their own
// native chats inside the Hivemind group, loose native chats under them, a slim IMPORTED CHATS divider, then the CLI groups.
const activeProject = () => S.st?.projects?.find((p) => p.id === S.st.activeProjectId) || null;
const currentThread = () => S.st?.threads?.find(t => t.id === S.threadId);
const currentProjectId = () => effectiveProjectId({ thread: currentThread() || null, projects: S.st?.projects, activeProjectId: S.st?.activeProjectId || null });
const currentProject = () => { const pid = currentProjectId(); return pid ? (S.st?.projects || []).find((p) => p.id === pid) || null : null; };
let showArchived = localStorage.getItem("hmd_show_archived") === "1";
const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } };
function renderSidebar() {
  const st = S.st;
  if (!st) return;
  const model = buildSidebarModel({ projects: st.projects, threads: st.threads });
  const live = (st.threads || []).filter((t) => !t.archived);
  // v1.2.5: a project picked with no threads yet stays on an empty chat (ready for a new one) instead of borrowing one.
  // v1.2.26: the fallback goes through switchDraft (restores its parked draft) and reloads its queue chips.
  if (S.threadId ? !(st.threads || []).some((t) => t.id === S.threadId) : !S.newChatReady) {
    const nextId = (latestThreadOf(st.activeProjectId) || [...live].sort(byPinThenRecent)[0])?.id || null;
    switchDraft(nextId); S.threadId = nextId; if (nextId) loadQueue(nextId);
  }
  const threadRow = (t, nested = false) => `<li data-id="${esc(t.id)}" class="${t.id === S.threadId ? "on" : ""}${t.pinned ? " pinned" : ""}${t.unread ? " unread" : ""}${t.archived ? " archived" : ""}${nested ? " proj-thread" : ""}" data-tip="${esc(t.title)}${t.unread ? " · unread" : ""} · right-click for more"><span class="thr-ico" aria-hidden="true"></span>${t.unread ? '<span class="unread-dot" aria-label="Unread"></span>' : ""}${t.pinned ? '<span class="pin-ico" aria-label="Pinned">✦</span>' : ""}<span class="li-t">${esc(t.title)}</span><button type="button" class="thr-folder-btn" data-assign-folder="${esc(t.id)}" data-tip="${esc(folderButtonTip(t))}" aria-label="Assign to project folder">${FOLDER_SVG}</button></li>`;
  // v1.2.19: a project row is gold ONLY when the open chat belongs to it (a native chat of that project), or when no
  // chat is open yet (the empty new-chat state right after clicking the project). Viewing an imported or a loose chat
  // highlights just that chat row; the top-bar #projPill still names the active workspace folder.
  const activeThr = currentThread();
  const projOn = (p) => (activeThr ? !activeThr.importedFrom && activeThr.projectId === p.id : p.id === st.activeProjectId);
  const rows = [];
  // v1.2.18: the group-header badges use a fixed gradient id, so an unchanged list renders byte-identical and setHtml
  // keeps the DOM (a fresh per-call id made every state push rebuild the whole sidebar).
  // v1.2.17: native Hivemind chats get the same collapsible pill group as the imported CLI chats (expanded by default,
  // folded state persisted under hmd_fold_hivemind). v1.2.18: shown whenever there is any project or native chat.
  if (model.folders.length || model.loose.length) {
    const folded = lsGet("hmd_fold_hivemind") === "1";
    rows.push(`<li class="thread-group thread-group-hivemind"><button data-origin="hivemind" aria-expanded="${!folded}" data-tip="Hivemind (${model.nativeCount})"><span class="tg-chev" aria-hidden="true">${folded ? "▸" : "▾"}</span><span class="cli-badge" data-cli="hivemind" style="--cc:#f5b301">${cliIconSvg("hivemind", { size: 14, id: "hmdcli-side-hivemind" })}</span><span class="tg-lbl">Hivemind (${model.nativeCount})</span>${foldedUnreadHtml([...model.loose, ...model.folders.flatMap((f) => f.threads)], { open: !folded, cls: "tg-unread" })}</button></li>`);
    if (!folded) {
      for (const { project: p, threads } of model.folders) {
        const open = lsGet(projFoldKey(p.id)) !== "1";
        rows.push(`<li class="proj-group${projOn(p) ? " on" : ""}${p.pinned ? " pinned" : ""}${!open && threads.some((t) => t.unread) ? " has-unread" : ""}" data-proj-id="${esc(p.id)}" aria-expanded="${open}" data-tip="${esc(p.name)} (${threads.length} chat${threads.length === 1 ? "" : "s"})${p.pinned ? " · pinned" : ""} · right-click for more"><button type="button" class="pg-chev" data-proj-toggle="${esc(p.id)}" aria-label="${open ? "Collapse" : "Expand"} ${esc(p.name)}">${open ? "▾" : "▸"}</button>${FOLDER_SVG}${p.pinned ? '<span class="pin-ico" aria-label="Pinned">✦</span>' : ""}<span class="li-t">${esc(p.name)}</span>${foldedUnreadHtml(threads, { open })}${threads.length ? `<span class="pg-count">${threads.length}</span>` : ""}<button type="button" class="pg-add" data-new-proj-thread="${esc(p.id)}" data-tip="New chat in ${esc(p.name)}" aria-label="New chat in ${esc(p.name)}">+</button></li>`);
        if (open) rows.push(...threads.map((t) => threadRow(t, true)));
      }
      rows.push(...model.loose.map((t) => threadRow(t)));
    }
  }
  if (model.groups.size) rows.push('<li class="sidebar-divider" role="separator" aria-label="Imported chats" data-tip="Imported chats"><span class="sd-lbl">Imported chats</span></li>');
  for (const [origin, items] of model.groups) {
    const folded = lsGet("hmd_fold_" + origin) === "1";
    const label = new Map([["codex","GPT / Codex"],["claude","Claude Code"],["antigravity","Antigravity"]]).get(origin) || origin.charAt(0).toUpperCase() + origin.slice(1);
    rows.push(`<li class="thread-group"><button data-origin="${esc(origin)}" aria-expanded="${!folded}" data-tip="${esc(label)} (${items.length})"><span class="tg-chev" aria-hidden="true">${folded ? "▸" : "▾"}</span><span class="cli-badge" data-cli="${esc(cliIconKey(origin))}" style="--cc:${esc(providerColor(origin === "antigravity" ? "gclaude" : origin))}">${cliBadgeHtml(cliIconKey(origin), appearance.cliIcons, { size: 14, id: `hmdcli-side-${esc(origin)}` })}</span><span class="tg-lbl">${esc(label)} (${items.length})</span>${foldedUnreadHtml(items, { open: !folded, cls: "tg-unread" })}</button></li>`);
    if (!folded) rows.push(...items.map((t) => threadRow(t)));
  }
  if (!rows.length) rows.push('<li class="muted">No threads</li>');
  const archived = model.archived;
  if (archived.length) {
    rows.push(`<li class="thread-archived-toggle"><button type="button" data-archived-toggle aria-expanded="${showArchived}" data-tip="${showArchived ? "Hide" : "Show"} archived threads (${archived.length})"><span class="tg-chev" aria-hidden="true">${showArchived ? "▾" : "▸"}</span><span class="arch-ico" aria-hidden="true"><svg viewBox="0 0 16 16" width="13" height="13" focusable="false"><path d="M2 3.5h12v3H2zM3 6.5v6a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-6M6.5 9h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/></svg></span><span class="tg-lbl">Archived (${archived.length})</span></button></li>`);
    if (showArchived) rows.push(...archived.map((t) => threadRow(t)));
  }
  if (setHtml($("#threadList"), rows.join(""))) markGroupCards($("#threadList"), sidebarOpening);
  sidebarOpening = null;
  composerMenu.sync();
  renderTopContext();
  renderGhost();
}
/** v1.2.30: the top-bar project pill (muted "— Imported" for an unassigned imported chat) + the centered chat header. */
function renderTopContext() {
  const st = S.st || {};
  const th = currentThread() || null;
  const pill = projectPillState({ thread: th, projects: st.projects, activeProjectId: st.activeProjectId });
  const pillEl = $("#projPill");
  const nameEl = $("#projPillName");
  if (nameEl.textContent !== pill.label) nameEl.textContent = pill.label;
  pillEl.classList.toggle("muted", pill.muted);
  pillEl.classList.toggle("imported", pill.imported && pill.muted);
  pillEl.dataset.tip = pill.tip;
  const h = chatHeaderModel({ thread: th, projects: st.projects, newChat: S.newChatReady || !th, activeProjectId: st.activeProjectId });
  const tEl = $("#chatHeadTitle");
  const gEl = $("#chatHeadTag");
  const head = $("#chatHead");
  if (tEl.textContent !== h.title) tEl.textContent = h.title;
  tEl.title = h.tip;
  head.classList.toggle("empty", h.empty);
  gEl.hidden = !h.tag;
  gEl.textContent = h.tag;
  gEl.dataset.kind = h.tagKind;
  // v1.2.30: replying to an imported chat forks it into a new native Hivemind chat; the chat box says so
  const box = $("#composer"); const ph = composerPlaceholder(th);
  if (box && box.placeholder !== ph) box.placeholder = ph;
  // v1.2.30 Chat -> Project -> Global: switching chats re-resolves the Chat pane background (after module init)
  const bgCtx = `${S.newChatReady ? "" : th?.id || ""}|${th?.projectId || (th ? "" : st.activeProjectId || "")}`;
  if (bgCtx !== lastBgCtx && S.st) { lastBgCtx = bgCtx; queueMicrotask(() => backgrounds.apply(S.st?.settings || {})); }
}
let lastBgCtx = "";
// ---- v1.2.19 Tab-to-accept next-prompt suggestion: a ghost line over the EMPTY chat box (zero extra AI calls; the
// suggestion rides on the last Queen / Direct reply). Tab fills it in, Escape dismisses it, typing / pasting hides it.
/** The suggestion to show right now, or "" (setting off, text typed, slash menu open, dismissed, none stored). */
function ghostSuggestion() {
  const box = $("#composer");
  const t = currentThread();
  if (!box || !t || S.st?.settings?.promptSuggestions === false) return "";
  const sug = typeof t.nextSuggestion === "string" ? t.nextSuggestion.trim() : "";
  if (!sug || box.value || !$("#slashPop")?.hidden) return "";
  if (S.ghostDismissed === `${t.id}\u0000${sug}`) return "";
  return sug;
}
function renderGhost() {
  const g = $("#composerGhost");
  const box = $("#composer");
  if (!g || !box) return;
  const sug = ghostSuggestion();
  if (!sug) {
    if (!g.hidden) g.hidden = true;
    box.classList.remove("has-ghost");
    return;
  }
  g.querySelector(".cg-text").textContent = sug;
  g.dataset.suggestion = sug;
  // pixel-align with the textarea's own text box (offsets, padding, font) inside #composerBox
  const cs = getComputedStyle(box);
  const lineH = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 13) * 1.5;
  const innerH = box.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
  g.classList.toggle("cg-single", innerH < lineH * 1.8);
  Object.assign(g.style, { left: `${box.offsetLeft}px`, top: `${box.offsetTop}px`, width: `${box.clientWidth}px`, height: `${box.clientHeight}px`,
    paddingTop: cs.paddingTop, paddingRight: cs.paddingRight, paddingBottom: cs.paddingBottom, paddingLeft: cs.paddingLeft,
    fontFamily: cs.fontFamily, fontSize: cs.fontSize, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing });
  box.classList.add("has-ghost");
  if (g.hidden) g.hidden = false;
}
/** Tab: put the suggestion into the chat box (Enter then sends it, or edit it first). */
function acceptGhost() {
  const sug = ghostSuggestion();
  const box = $("#composer");
  if (!sug || !box) return false;
  box.value = sug;
  renderGhost();
  box.focus();
  box.setSelectionRange(sug.length, sug.length);
  autosizeComposer();
  return true;
}
function dismissGhost() {
  const sug = ghostSuggestion();
  const t = currentThread();
  if (!sug || !t) return false;
  S.ghostDismissed = `${t.id}\u0000${sug}`;
  renderGhost();
  return true;
}
// v1.2.30 pill cards: every sidebar group (Hivemind, Antigravity, Claude Code, GPT / Codex) reads as ONE rounded card -
// its full-width pill header with the group's project folders + chats inset INSIDE it when expanded. The list stays a
// flat <li> run (drag, context menus, keyboard and tests unchanged); this only tags the rows: .tg-open on an expanded
// header, .tg-item on its rows, .tg-last on the card's final row, .tg-anim on the rows of a group that just opened.
let sidebarOpening = null;
function markGroupCards(ul, opening = null) {
  if (!ul) return;
  let head = null;
  let last = null;
  let anim = false;
  const close = () => {
    if (head) head.classList.toggle("tg-open", !!last);
    if (last) last.classList.add("tg-last");
    head = null;
    last = null;
    anim = false;
  };
  for (const li of ul.children) {
    if (li.classList.contains("thread-group")) {
      close();
      head = li;
      anim = Boolean(opening) && li.querySelector("[data-origin]")?.dataset.origin === opening;
      continue;
    }
    if (head && (li.matches("li[data-id]") || li.classList.contains("proj-group"))) {
      li.classList.add("tg-item");
      if (anim) li.classList.add("tg-anim");
      last = li;
      continue;
    }
    close();
  }
  close();
}
/** v1.2.18: make a project active WITHOUT switching the open chat (used when a chat inside another project is opened). */
async function setActiveProjectQuiet(id) {
  if (!id || id === S.st?.activeProjectId || !S.st?.projects?.some((p) => p.id === id)) return;
  await api("/api/projects/active", { projectId: id });
  S.st.activeProjectId = id;
  loadGit(); loadPlanned();
}
/** v1.2.18: open a chat from the list; a chat inside a project makes that project active as well. */
async function openThreadRow(id) {
  const th = S.st?.threads?.find((x) => x.id === id);
  try { if (th?.projectId) await setActiveProjectQuiet(th.projectId); } catch (e) { toast(e.message, { error: true }); }
  openThread(id);
}
function toggleProjFold(id, open) {
  const now = lsGet(projFoldKey(id)) !== "1";
  lsSet(projFoldKey(id), (open ?? !now) ? "0" : "1");
}
/** v1.2.18: the "+" on a project row: select that project and start a new chat inside it. */
async function newChatInProject(pid) {
  try {
    await setActiveProjectQuiet(pid);
    lsSet("hmd_fold_hivemind", "0");
    toggleProjFold(pid, true);
    const t = await api("/api/threads", { projectId: pid, title: "New chat" });
    enterThreadDraft(t.id); // v2.4.5 (CTX-01): the box follows its owner thread (a send in flight keeps its own text)
    S.threadId = t.id; S.newChatReady = false; S.editing = null; localStorage.setItem("hmd_thread", t.id);
    await refreshState();
    loadGit(); loadPlanned(); loadNotes();
    if (typeof fileExplorer !== "undefined") fileExplorer?.refresh();
    setTab("chat");
    $("#composer").focus();
  } catch (e) { toast(e.message, { error: true }); }
}
/** v1.2.18: folder path box for the plain browser (the desktop app uses the native folder picker). */
function folderPathModal(title) {
  return new Promise((resolve) => {
    const { back, form, close } = modal(`<form class="modal small"><h3>${esc(title)}</h3><label class="field">Folder path<span class="path-row"><input name="v" required placeholder="Full path to the project folder" autocomplete="off" spellcheck="false">${IN_SHELL ? `<button type="button" class="btn path-browse" data-browse data-tip="Choose the project folder">Browse…</button>` : ""}</span><small>A project named after the folder is created (or reused when it already exists).</small></label><div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">Use folder</button></div></form>`, { onDismiss: () => resolve(null) });
    form.v.focus();
    const done = (v) => {
      close();
      resolve(v);
    };
    back.querySelector("[data-x]").onclick = () => done(null);
    const browse = back.querySelector("[data-browse]");
    if (browse) browse.onclick = async () => {
      try {
        const d = await pickSyncFolder(title);
        if (typeof d === "string" && d) form.v.value = d;
      } catch { /* keep typing */ }
    };
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const v = form.v.value.trim();
      if (v) done(v);
    };
  });
}
/** v1.2.18 1-click folder-to-project: native chat -> moved into the folder's project; imported chat -> copied into it. */
async function assignThreadToFolder(id) {
  const t = S.st?.threads?.find((x) => x.id === id);
  if (!t) return;
  const title = "Choose project folder";
  let dir = null;
  if (IN_SHELL) {
    try {
      dir = await pickSyncFolder(title);
    } catch {
      dir = await folderPathModal(title);
    } // picker unavailable: type it
  } else dir = await folderPathModal(title);
  if (typeof dir !== "string" || !dir.trim()) return; // cancelled
  try {
    const r = await api(`/api/threads/${encodeURIComponent(id)}/assign-project`, { path: dir.trim() });
    lsSet("hmd_fold_hivemind", "0");
    toggleProjFold(r.project.id, true);
    await refreshState();
    if (S.st) S.st.activeProjectId = r.project.id;
    openThread(r.thread.id);
    setTab("chat");
    loadGit();
    loadPlanned();
    toast(`${r.copied ? "Copied" : "Moved"} into ${r.createdProject ? "new " : ""}project ${r.project.name}`, { ms: 2200 });
  } catch (e) { toast(e.message, { error: true }); }
}
$("#threadList").addEventListener("click", (e) => {
  const fb = e.target.closest("[data-assign-folder]");
  if (fb) { e.stopPropagation(); e.preventDefault(); assignThreadToFolder(fb.dataset.assignFolder); return; }
  const np = e.target.closest("[data-new-proj-thread]");
  if (np) {
    e.stopPropagation();
    e.preventDefault();
    newChatInProject(np.dataset.newProjThread);
    return;
  }
  const chev = e.target.closest("[data-proj-toggle]");
  if (chev) {
    e.stopPropagation();
    toggleProjFold(chev.dataset.projToggle);
    renderSidebar();
    return;
  }
  const pg = e.target.closest("li.proj-group[data-proj-id]");
  if (pg) {
    // v1.2.5 / v1.2.18: clicking a project selects it (and opens its latest chat) and makes sure it is expanded;
    // clicking the already-active project just folds / unfolds it.
    const pid = pg.dataset.projId;
    if (pid === S.st?.activeProjectId) { toggleProjFold(pid); renderSidebar(); }
    else { toggleProjFold(pid, true); selectProject(pid); }
    return;
  }
  if (e.target.closest("[data-archived-toggle]")) {
    showArchived = !showArchived;
    lsSet("hmd_show_archived", showArchived ? "1" : "0");
    renderSidebar();
    return;
  }
  const group = e.target.closest("[data-origin]");
  if (group) {
    sidebarOpening = group.getAttribute("aria-expanded") === "true" ? null : group.dataset.origin; // v1.2.30: slide its rows in
    lsSet("hmd_fold_" + group.dataset.origin, group.getAttribute("aria-expanded") === "true" ? "1" : "0");
    renderSidebar(); return;
  }
  const li = e.target.closest("li[data-id]");
  if (li && !dock.justDragged()) openThreadRow(li.dataset.id); });
// v1.2.3: drag a thread sideways out of the Threads list onto the workspace -> it opens in its own docked chat pane.
// v1.2.18: a press on a row's button (folder / + / chevron) never starts that drag.
let thrPress = null;
$("#threadList").addEventListener("pointerdown", (e) => {
  const li = e.target.closest("li[data-id]");
  thrPress = li && !e.target.closest("button") && e.button === 0 && !POPOUT ? { id: li.dataset.id, x: e.clientX, y: e.clientY, box: $("#threadList").getBoundingClientRect() } : null;
});
window.addEventListener("pointermove", (e) => {
  if (!thrPress) return;
  const dx = e.clientX - thrPress.x;
  const dy = e.clientY - thrPress.y;
  if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
    thrPress = null;
    return;
  } // a vertical move is a scroll / selection
  const out = e.clientX < thrPress.box.left - 4 || e.clientX > thrPress.box.right + 4;
  if (Math.abs(dx) < 36 && !out) return;
  const p = thrPress;
  thrPress = null;
  if (layoutNow().locked) {
    toast("Unlock the layout to open a thread in its own pane", { ms: 2000 });
    return;
  }
  dock.startHeldDrag(chatPaneId(p.id), e);
});
window.addEventListener("pointerup", () => { thrPress = null; });

// ==== Split chat panes — a chat in its own docked pane, with its own chat box ====
const chatPanes = new Map(); // paneId -> { el, sig }
function chatPaneTitle(id) {
  const t = S.st?.threads?.find((x) => x.id === threadOfPane(id));
  return `Chat · ${t?.title || "thread"}`;
}
function createChatPane(id) {
  const tid = threadOfPane(id);
  if (!tid) return null;
  const el = document.createElement("div");
  el.className = "dpanel fill chatpane";
  el.dataset.tone = "main";
  el.dataset.chatThread = tid;
  el.innerHTML = `<div class="cp-bar"><span class="cp-t"></span><button type="button" class="btn ghost sm" data-cp="main" data-tip="Open this thread in the main chat"><span aria-hidden="true">→</span><span class="lbl"> Main chat</span></button></div>`
    + `<div class="chat-scroll cp-list chat"></div>`
    + `<div class="choice-dock cp-choice-dock" hidden></div>`
    + `<div class="attach-row cp-att" hidden></div>`
    + `<form class="cp-form"><button type="button" class="btn ghost sm cp-pick" aria-label="Attach image or file" data-tip="Attach image or file">+</button><input type="file" class="cp-file" accept="image/png,image/jpeg,image/gif,image/webp,text/*,.md,.json,.log,.js,.mjs,.ts,.tsx,.jsx,.py,.rs,.cpp,.h,.c,.go,.yml,.yaml,.toml,.sh,.ps1,.css,.html,.xml,.sql,.csv,.java,.rb,.cs,.swift,.kt,.ini,.diff" multiple hidden><textarea rows="2" spellcheck="false" data-hmd-spell placeholder="Message this thread… (Enter to send · Alt+Enter sends now while busy)" aria-label="Message this thread"></textarea><button type="submit" class="btn sm" data-tip="Send to this thread (Enter) · Alt+Enter sends right away while it is busy">Send</button></form>`;
  bindChoiceDock(el.querySelector(".cp-choice-dock"), () => tid);
  el.addEventListener("click", (e) => {
    if (e.target.closest("[data-cp=main]")) {
      goToThread(tid);
      return;
    }
    if (appActionCards.onClick(e)) return; // v2.10.0
    const choiceChange = e.target.closest("[data-choice-change]");
    if (choiceChange) {
      const msgId = choiceChange.dataset.choiceChange;
      const th = S.st?.threads?.find((x) => x.id === tid);
      if (msgId && !isChoiceReadOnly(th)) reopenChoiceCard(tid, msgId, el.querySelector(".cp-choice-dock"));
      return;
    }
    const choiceStatus = e.target.closest("[data-choice-status]");
    if (choiceStatus) {
      expandChoiceDockFor(el.querySelector(".cp-choice-dock"), tid, choiceStatus.dataset.choiceStatus);
      return;
    }
    if (copyReplyFromClick(e.target, S.st?.messages?.[tid], copyText, msgText)) return; // this pane's own thread
    const readBtn = e.target.closest("[data-readmsg]");
    if (readBtn) { const mi = Number(readBtn.dataset.readmsg); const m = (S.st?.messages?.[tid] || [])[mi]; if (m) S.voice?.readAloud(readMsgKey(tid, mi, m), msgText(m)); return; }
    const copyBtn = e.target.closest("[data-copy-code]"); // v1.2.3: code Copy, smart links + attachment chips work here too
    if (copyBtn) {
      copyText(copyBtn.closest(".code-block")?.querySelector("pre")?.textContent || "", "code");
      return;
    }
    if (openImageFrom(e.target)) { e.preventDefault(); return; } // v1.2.15: images / image tiles -> full-window lightbox
    const link = e.target.closest("[data-link-kind]");
    if (link) { e.preventDefault(); openLink(link.dataset.linkKind, link.dataset.href, link); return; }
  });
  el.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.closest?.(".cp-list") && openImageFrom(e.target)) e.preventDefault(); });
  const form = el.querySelector(".cp-form"); const ta = form.querySelector("textarea");
  const attRow = el.querySelector(".cp-att");
  const fileInp = form.querySelector(".cp-file");
  const paneAttachments = [];
  const renderPaneAtt = () => {
    renderAttachmentRow(attRow, paneAttachments);
    chatPanes.get(id)?.savePane?.();
  };
  el._dropTarget = { list: paneAttachments, onRender: renderPaneAtt, focus: () => ta.focus() };
  form.querySelector(".cp-pick").onclick = async () => {
    if (IN_SHELL) {
      await pickLocalFilesInto(paneAttachments, renderPaneAtt, () => ta.focus()); // v2.4 Wave C3: real errors, no silent fallback
      return;
    }
    fileInp.click();
  };
  fileInp.onchange = async (e) => {
    await attachFilesTo(paneAttachments, e.target.files, renderPaneAtt);
    e.target.value = "";
  };
  attRow.addEventListener("click", (e) => {
    const v = e.target.closest("button[data-view]");
    if (v) { const a = paneAttachments[Number(v.dataset.view)]; if (a?.dataUrl) openLightbox(a.dataUrl, v); return; }
    const b = e.target.closest("button[data-i]");
    if (b) {
      paneAttachments.splice(Number(b.dataset.i), 1);
      renderPaneAtt();
    }
  });
  ta.addEventListener("paste", (e) => {
    const imgs = filesFromTransfer(e.clipboardData).filter((f) => /^image\//.test(f.type || ""));
    if (!imgs.length) return;
    e.preventDefault();
    attachFilesTo(paneAttachments, imgs, renderPaneAtt, { pasted: true });
  });
  {
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    let depth = 0;
    const off = () => {
      depth = 0;
      el.classList.remove("drop-on");
    };
    el.addEventListener("dragenter", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      el.classList.add("drop-on");
    });
    el.addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      el.classList.add("drop-on");
    });
    el.addEventListener("dragleave", (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) el.classList.remove("drop-on");
    });
    el.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      off();
      const files = filesFromTransfer(e.dataTransfer);
      if (files.length) {
        attachFilesTo(paneAttachments, files, renderPaneAtt);
        ta.focus();
      }
    });
  }
  let sendNow = false; // v1.2.15 Alt+Enter: send right away (Send-now semantics) instead of queueing while busy
  ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendNow = e.altKey && !e.ctrlKey; form.requestSubmit(); } });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const now = sendNow;
    sendNow = false;
    if (!await waitPendingAttachments(paneAttachments)) return;
    const text = [ta.value.trim(), ...paneAttachments.map((a) => a.text)].filter(Boolean).join("\n\n")
      || (paneAttachments.some((a) => a.localRef) ? "See linked local file(s)." : paneAttachments.length ? "See attached images." : "");
    if (!text) return;
    const sentAtt = [...paneAttachments];
    ta.disabled = true;
    try {
      const body = { text, ...(now ? { now: true } : {}) };
      const atts = outgoingAttachments(sentAtt);
      if (atts.length) body.attachments = atts;
      const lfiles = outgoingLocalFiles(sentAtt);
      if (lfiles.length) body.localFiles = lfiles;
      const r = await api(`/api/threads/${encodeURIComponent(tid)}/message`, body);
      ta.value = "";
      for (const a of sentAtt) {
        const idx = paneAttachments.indexOf(a);
        if (idx >= 0) paneAttachments.splice(idx, 1);
      }
      renderPaneAtt();
      if (r?.now && r.mode !== "idle") toast(sentNowToast(r), { ms: 2000 });
      await refreshState(); renderChatPane(id, true); openForkedThread(r);
    }
    catch (err) {
      toast(err.message, { error: true });
    }
    finally {
      ta.disabled = false;
      ta.focus();
    }
  });
  // v1.2.34: new-messages pill of this pane + its own unsent draft (key "pane:<thread>")
  const cp = { el, sig: "", count: null, newMi: -1, newPill: document.createElement("button") };
  const plist = el.querySelector(".cp-list");
  cp.newPill.type = "button";
  cp.newPill.className = "new-msg-pill cp-new-pill";
  cp.newPill.textContent = NEW_PILL_TEXT;
  cp.newPill.hidden = true;
  const pillHost = document.createElement("div");
  pillHost.className = "chat-pills-host";
  pillHost.append(cp.newPill);
  plist.after(pillHost);
  const newEl = () => plist.children[cp.newMi] || null;
  const relTop = (n) => (n.getBoundingClientRect().top - plist.getBoundingClientRect().top) / cssZoom(plist);
  cp.syncPill = () => {
    const n = cp.newMi < 0 ? null : newEl();
    const seen = !n || !plist.clientHeight || firstLineSeen(relTop(n), plist.clientHeight);
    if (seen) cp.newMi = -1;
    cp.newPill.hidden = seen;
  };
  plist.addEventListener("scroll", () => { if (cp.newMi >= 0) cp.syncPill(); });
  cp.newPill.addEventListener("click", () => {
    const n = newEl();
    cp.newMi = -1;
    cp.newPill.hidden = true;
    cp.unpin?.();
    if (n) for (let i = 0; i < 2; i++) plist.scrollTop += relTop(n) - jumpTopPx(plist.clientHeight);
  });
  const paneKey = `pane:${tid}`;
  let paneSaveT = 0;
  const savePane = () => {
    clearTimeout(paneSaveT);
    paneSaveT = 0;
    composerMemory.save(paneKey, { text: ta.value, attachments: paneAttachments });
  };
  const parked = composerMemory.all().find(([k]) => k === paneKey)?.[1];
  if (parked) {
    ta.value = parked.text;
    paneAttachments.push(...parked.attachments);
    renderPaneAtt();
  }
  ta.addEventListener("input", () => { if (!paneSaveT) paneSaveT = setTimeout(savePane, 300); });
  addEventListener("pagehide", () => { if (el.isConnected) savePane(); });
  cp.savePane = savePane;
  chatPanes.set(id, cp);
  renderChatPane(id, true);
  return el;
}
function renderChatPane(id, force = false) {
  const cp = chatPanes.get(id);
  if (!cp) return;
  const tid = threadOfPane(id);
  const th = S.st?.threads?.find((x) => x.id === tid);
  if (!threadMessagesLoaded(tid)) { cp.sig = ""; cp.el.querySelector(".cp-list").innerHTML = `<div class="muted" data-chat-loading>Loading chat…</div>`; ensureThreadMessages(tid); return; } // v2.4.2 DAT-08
  const msgs = S.st?.messages?.[tid] || [];
  const latestChoiceId = isChoiceReadOnly(th) ? null : latestChoiceCardId(msgs);
  const choiceSig = msgs.map((m) => (m?.meta?.questions ? `${m.id}:${m.meta.questions.status}:${m.meta.questions.summary || ""}` : m?.meta?.stepChecklist ? `${m.id}:steps` : appCardSig(m))).filter(Boolean).join(",");
  const sig = `${th?.title || ""}|${msgs.length}|${msgs[msgs.length - 1]?.text?.length || 0}|${S.thinking.get(tid) || ""}|${choiceSig}|${latestChoiceId || ""}`;
  if (force || sig !== cp.sig) {
    cp.sig = sig;
    cp.el.querySelector(".cp-t").textContent = th ? th.title : "Thread deleted";
    dock.setTitle(id, chatPaneTitle(id));
    const list = cp.el.querySelector(".cp-list");
    const top = list.scrollTop;
    const before = cp.count;
    cp.count = msgs.length;
    const hiddenMis = hiddenChoiceAnswerIndexes(msgs); // v1.3.9: answers show only as the card's ✓ pill
    const renderPaneMsg = (m, mi) => {
      if (hiddenMis.has(mi)) return "";
      if (m.role === "system" && m.meta?.questions) {
        const canChange = Boolean(latestChoiceId && m.id === latestChoiceId && m.meta.questions.status === "answered");
        return choiceCardHtml(m, mi, { canChange });
      }
      if (m.role === "system" && m.meta?.appAction) return appActionCardHtml(m, { threadId: tid });
      if (m.role === "system" && m.meta?.askQueen) return askQueenHtml(m, { threadId: tid });
      return transcriptHtml(m);
    };
    list.innerHTML = !th ? '<div class="empty">This thread was deleted — close this pane.</div>'
      : (msgs.map(renderPaneMsg).join("") || '<div class="empty">No messages yet.</div>') + typingHtml(tid); // v1.2.15: the same live indicator as the main chat
    // v1.2.34: a reply never moves the pane; only opening it (or the user's own send) goes to the end
    if (force) {
      cp.unpin?.();
      cp.unpin = pinToBottom(list);
      cp.newPill.hidden = true;
    } // v1.2.13: settles with content-visibility
    else {
      cp.unpin?.();
      list.scrollTop = top;
      const mi = before == null ? -1 : newestUnseen(msgs, before);
      if (mi >= 0) {
        cp.newMi = mi;
        requestAnimationFrame(() => cp.syncPill());
      }
    }
    cp.el.querySelector(".cp-form").hidden = !th;
    tickTyping();
  }
  patchStepCards(cp.el, msgs); // v1.2.34
  renderChoiceDockFor(cp.el.querySelector(".cp-choice-dock"), tid, { force });
}
function renderChatPanes() { for (const id of chatPanes.keys()) renderChatPane(id); }
/** v1.2.8 Live Folder Sync: opening an imported chat checks its CLI log instantly (one stat(); parsed only if it grew). */
function syncOpenedThread(id) {
  const t = S.st?.threads?.find((x) => x.id === id);
  if (!t?.importedKey) return;
  api(`/api/sync/thread/${encodeURIComponent(id)}`, {}).then((r) => { if (r?.updated) refreshSoon(); }).catch(() => {});
}
const pickSyncFolder = (title) => shellInvoke("win_pick_folder", { title });
/** Show a thread in the main chat (marks it read). */
// ==== Drafts and opening chats — every chat keeps its own unsent text (CTX-01) ====
/** v1.2.26 audit R4: per-thread composer drafts. Switching threads used to carry the half-typed text (and attached
 *  images) into the next thread, where Enter sent it to the wrong chat. Now the text + attachments are parked under the
 *  thread they were typed in and come back when that thread is opened again ("" = the New chat draft). */
const composerMemory = createComposerMemory(); // v1.2.34: survives a restart
S.drafts = new Map(composerMemory.all());
/** Write the open thread's unsent message to storage (an empty box keeps a draft that is still parked for it). */
function saveDraftNow() {
  clearTimeout(S.draftSaveT);
  S.draftSaveT = 0;
  const tid = composerOwner(); // v2.4.5: mid-send the box may still hold the sending thread's text
  const live = composer.value.trim() || S.attachments.length ? { text: composer.value, attachments: S.attachments } : null;
  composerMemory.save(tid, live || S.drafts.get(tid) || null);
}
function queueDraftSave() { if (!S.draftSaveT) S.draftSaveT = setTimeout(saveDraftNow, 300); }
/** Chat box height of a thread: its own, else (nothing saved per thread yet) the one height older versions kept. */
function loadComposerHeight(tid) {
  if (!composerMemory.hasHeights()) return;
  composerManual = composerMemory.height(tid);
}
addEventListener("pagehide", saveDraftNow);
function switchDraft(toTid) {
  // v2.4.5: a switch skipped mid-send left the box holding its OWNER thread's text (S.draftOwner); the deferred switch
  // (settleDraftSwitch() when the send ends) moves it from that owner, never from the thread that is open by then.
  const from = S.draftOwner ?? (S.threadId || "");
  const to = toTid || "";
  if (S.sending) { if (from !== to && S.draftOwner == null) S.draftOwner = from; return; }
  S.draftOwner = null;
  if (from === to) return;
  const text = composer.value;
  // v1.2.26: no `else delete(from)` — if a switch was skipped mid-send, `from` may still hold its own parked draft.
  if (text.trim() || S.attachments.length) S.drafts.set(from, { text, attachments: S.attachments });
  composerMemory.save(from, S.drafts.get(from) || null); // v1.2.34
  clearTimeout(S.draftSaveT);
  S.draftSaveT = 0;
  const next = S.drafts.get(to);
  S.drafts.delete(to);
  loadComposerHeight(to);
  composer.value = next?.text || "";
  S.attachments = next?.attachments || [];
  composer.dispatchEvent(new Event("hmd:composer-reset")); // v1.2.31: spelling forgets the old thread's undo state (decoupled, TDZ-safe)
  renderAttachments();
  composer.dispatchEvent(new Event("input"));
  autosizeComposer();
}
/** v2.4.5: the thread whose text is in the chat box right now (differs from S.threadId only during a send). */
function composerOwner() { return S.draftOwner ?? (S.threadId || ""); }
/** v2.4.5: finish a thread switch that was skipped while a send was in flight (the open thread gets its own draft back). */
function settleDraftSwitch() { if (S.draftOwner != null && !S.sending) switchDraft(S.threadId); }
/** v2.4.5 (CTX-01): every navigation that sets S.threadId (New Chat, project "+", import) moves the chat box through
 *  switchDraft() first, so a send in flight keeps owning its text (S.draftOwner) instead of the new thread taking it. */
function enterThreadDraft(id) {
  if (S.capPick && S.capPick.threadId !== id) closeCapPicker(); // a picker card belongs to the thread it was asked in
  switchDraft(id);
}
function openThread(id) {
  if (S.capPick && S.capPick.threadId !== id) closeCapPicker(); // a picker card belongs to the thread it was asked in
  switchDraft(id);
  S.threadId = id;
  S.newChatReady = false;
  S.editing = null;
  localStorage.setItem("hmd_thread", id);
  renderSidebar(); renderChat(true); loadQueue(id); contextWidget.refreshSoon();
  loadGit(); loadPlanned(); loadNotes(); // v2.3 CTX-02: the previous project's notes.md banner clears at once
  studioProjectSwitched(); // v2.6.0 (CTX-02): Studio follows the open chat's project
  if (typeof fileExplorer !== "undefined") fileExplorer?.refresh();
  if (typeof dock !== "undefined" && (dock.isVisible("diffs") || dock.isPopped("diffs"))) loadDiffs();
  syncOpenedThread(id);
  setThreadUnread(id, false); // v1.3.29: the badge clears the moment the thread opens (after renderChat read the flag)
}
/** v1.3.29: set a thread's saved unread flag (the single source of truth); the sidebar updates at once, the server follows. */
function setThreadUnread(id, unread) {
  const t = S.st?.threads?.find((x) => x.id === id);
  if (!t || Boolean(t.unread) === unread) return;
  t.unread = unread; renderSidebar();
  api(`/api/threads/${encodeURIComponent(id)}/update`, { unread }).catch(() => refreshSoon());
}
/** v1.3.29: which chats the user can see right now. Options (or any modal) covering the window counts as off-chat. */
function unreadView() {
  const back = document.getElementById("modalBack");
  if (back && !back.hidden) return { activeThreadId: S.threadId, mainChatVisible: false, paneThreadIds: [] };
  const shown = (pid) => dock.isVisible(pid) || dock.isPopped(pid);
  return { activeThreadId: S.threadId, mainChatVisible: shown("chat"), paneThreadIds: [...chatPanes.keys()].filter(shown).map(threadOfPane) };
}
/** v1.3.29: returning to a chat (chat panel / pane shown again, Options closed) reads the unread threads now on screen. */
function readThreadsOnScreen() {
  if (POPOUT) return;
  for (const id of threadsToMarkRead({ threads: S.st?.threads, ...unreadView() })) setThreadUnread(id, false);
}
// v1.3.29: closing Options (or any modal over the window) is a return to the chat too -> read what is now on screen
{ const back = document.getElementById("modalBack"); if (back && !POPOUT) new MutationObserver(() => { if (back.hidden) readThreadsOnScreen(); }).observe(back, { attributes: true, attributeFilter: ["hidden"] }); }
/** v1.2.5: the project's most recently updated (non-archived) thread, or null. */
function latestThreadOf(projectId) {
  return [...(S.st?.threads || [])].filter((t) => t.projectId === projectId && !t.archived).sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))[0] || null;
}
let fileExplorer = null; // initialized after dock / sidePreview setup
async function selectProject(id) {
  try {
    if (id !== S.st?.activeProjectId) await api("/api/projects/active", { projectId: id });
    S.st.activeProjectId = id;
    const t = latestThreadOf(id);
    S.editing = null;
    if (S.capPick && S.capPick.threadId !== t?.id) closeCapPicker();
    if (t) {
      openThread(t.id);
    } else {
      switchDraft(null);
      S.threadId = null;
      S.newChatReady = true;
      localStorage.removeItem("hmd_thread");
      localStorage.setItem("hmd_new_chat", "1");
      renderSidebar();
      renderChat(true);
      renderQueue();
      contextWidget.refreshSoon();
      loadNotes();
    }
    loadGit();
    loadPlanned();
    if (typeof studioProjectSwitched !== "undefined")
      studioProjectSwitched(); // v2.6.0: an empty project has no openThread() to do it
    if (typeof fileExplorer !== "undefined") fileExplorer?.refresh();
  } catch (e) { toast(e.message, { error: true }); }
}
/** v2.6.2 (CTX-04): the open chat when it is a native chat outside every project, else null (project / imported chats never move). */
function standaloneThread() { const th = currentThread(); return th && !th.projectId && !th.importedFrom ? th : null; }
/** v2.6.2 (CTX-04): put a standalone chat into a project in place: the same chat stays open, everything around it follows. */
async function linkThreadToProject(tid, project, done = `Linked chat to ${project.name}`) {
  const own = S.st.threads.find((x) => x.id === tid);
  if (!own || own.projectId || own.importedFrom) return selectProject(project.id); // it got a project (or was deleted) meanwhile: never move it
  const updated = await api(`/api/threads/${encodeURIComponent(tid)}/update`, { projectId: project.id });
  if (S.threadId === tid && project.id !== S.st.activeProjectId) {
    await api("/api/projects/active", { projectId: project.id });
    S.st.activeProjectId = project.id;
  }
  const t = S.st.threads.find((x) => x.id === tid);
  if (t) t.projectId = updated?.projectId || project.id;
  toggleProjFold(project.id, true);
  await refreshState();
  loadGit();
  loadPlanned();
  loadNotes();
  studioProjectSwitched();
  if (typeof fileExplorer !== "undefined") fileExplorer?.refresh();
  if (dock.isVisible("diffs") || dock.isPopped("diffs")) loadDiffs();
  toast(done);
}
/** v2.6.2: the project menu, built once for both the #projMenu dropdown and the mirrored menu, so they never differ. */
function projMenuItems() {
  const th = currentThread() || null; const link = standaloneThread();
  const pill = projectPillState({ thread: th, projects: S.st?.projects, activeProjectId: S.st?.activeProjectId }); // v1.2.30
  const note = link ? "Link this chat to a project" : !pill.muted || !th ? "" : pill.imported ? "Imported chat · not in a project" : "Standalone chat · not in a project";
  return [
    ...(note ? [{ label: note, disabled: true }, "-"] : []),
    ...(S.st?.projects || []).map((p) => ({ label: p.name, projectId: p.id, checked: p.id === pill.projectId, action: () => (link ? linkThreadToProject(link.id, p).catch(failToast) : selectProject(p.id)) })),
    "-",
    { label: "Add project…", icon: "+", action: () => addProjectModal(link ? { linkThreadId: link.id } : {}) },
  ];
}
let projMenuShown = []; // the items #projMenu was drawn from
$("#projPill").onclick = (e) => {
  e.stopPropagation();
  const m = $("#projMenu"); const items = projMenuShown = projMenuItems();
  m.innerHTML = items.map((it, i) => (it === "-" ? "" : it.disabled ? `<div class="menu-note muted">${esc(it.label)}</div>`
    : it.projectId ? `<button data-pi="${i}" data-id="${esc(it.projectId)}" class="${it.checked ? "on" : ""}">${esc(it.label)}</button>` : `<button data-pi="${i}" data-add>+ ${esc(it.label)}</button>`)).join("");
  m.hidden = !m.hidden;
  if (!m.hidden) mirrorTopMenu(m, items);
};
$("#projMenu").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  $("#projMenu").hidden = true;
  projMenuShown[Number(b.dataset.pi)]?.action();
});
document.addEventListener("click", (e) => { if (!e.target.closest("#projMenu")) $("#projMenu").hidden = true; });
$("#addProject").onclick = () => {
  const th = standaloneThread();
  addProjectModal(th && (S.st?.messages?.[th.id] || []).length > 0 ? { linkThreadId: th.id } : {});
};
// v1.2 ↓ Import: 1-click import of Claude Code / Codex / Antigravity chats; opens the imported thread right away.
async function openImportedThread(t) {
  await refreshState();
  const th = S.st?.threads?.find((x) => x.id === t.id);
  if (!th) return;
  if (th.projectId && th.projectId !== S.st.activeProjectId) await selectProject(th.projectId);
  enterThreadDraft(th.id); // v2.4.5 (CTX-01): never let the imported chat inherit (or take over) another thread's draft
  S.threadId = th.id;
  S.newChatReady = false;
  localStorage.setItem("hmd_thread", th.id);
  renderSidebar();
  renderChat(true);
  setTab("chat");
  loadGit();
  loadPlanned();
  if (typeof fileExplorer !== "undefined") fileExplorer?.refresh();
  syncOpenedThread(th.id);
}
$("#openWizard").onclick = () => projectWizard.open();
$("#importThreads").onclick = () => openChatImport({
  dismissOpen: () => dismissActiveModal(), // v2.6.1 (MNU-10): #modalBack has one owner at a time
  back: $("#modalBack"), api, apiPatch, toast,
  onImported: (t) => openImportedThread(t),
  pickFolder: IN_SHELL ? (title) => pickSyncFolder(title) : null,
  registerModal: (rec) => { activeModal = rec; },
});
$("#addThread").onclick = async () => {
  // v1.3.17 / v2.1.5: top "New chat" always creates a clean standalone chat (projectId: null); per-project right-click / `+` creates inside a project.
  try {
    lsSet("hmd_fold_hivemind", "0");
    const t = await api("/api/threads", { projectId: null, title: "New chat" });
    enterThreadDraft(t.id); // v2.4.5 (CTX-01)
    S.threadId = t.id; S.newChatReady = false; localStorage.setItem("hmd_thread", t.id);
    await refreshState();
    loadGit();
    loadPlanned();
    loadNotes(); // v2.3 CTX-02: a standalone New Chat clears the last project's notes.md banner at once
    if (typeof fileExplorer !== "undefined") fileExplorer?.refresh();
    if (typeof dock !== "undefined" && (dock.isVisible("diffs") || dock.isPopped("diffs"))) loadDiffs();
    $("#composer").focus();
  } catch (e) { toast(e.message, { error: true }); }
};
/** v2.6.2: linkThreadId = the standalone chat this dialog offers to put into the new project (ticked by default). */
function addProjectModal(opts = {}) {
  // v1.2.4: placeholder only (never a pre-filled fake name); native folder picker (win_pick_folder) inside the desktop app.
  // v1.2.26 audit R2: shared modal() (Escape / backdrop / Tab trap / focus restore)
  const { back, form: f, close } = modal(`<form class="modal small"><h3>Add project</h3>
    <label class="field">Name<input name="name" required maxlength="120" placeholder="New Project"></label>
    <label class="field" style="margin-top:10px">Folder path<span class="path-row"><input name="path" required placeholder="${IN_SHELL ? "Click to choose a folder, or type / paste a path" : "Full path to the project folder"}" autocomplete="off" spellcheck="false">${IN_SHELL ? `<button type="button" class="btn path-browse" data-browse data-tip="Choose the project folder">Browse…</button>` : ""}</span><small>planned.md in that folder is picked up automatically.${IN_SHELL ? " Tab into the box to type or paste a path instead." : ""}</small></label>${opts.linkThreadId ? `
    <label class="chk" style="margin-top:10px"><input type="checkbox" name="link" checked> Link current chat to this project</label>` : ""}
    <div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">Add project</button></div></form>`);
  f.name.focus();
  back.querySelector("[data-x]").onclick = close;
  let picking = false;
  let manual = !IN_SHELL;
  const pickFolder = async () => {
    if (!IN_SHELL || picking) return;
    picking = true;
    try {
      const dir = await shellInvoke("win_pick_folder", { title: "Select project folder" });
      if (typeof dir === "string" && dir) {
        f.path.value = dir;
        const name = projectNameFromFolder(dir);
        if (!f.name.value.trim() && name) f.name.value = name; // only an EMPTY Name box is auto-filled
        back.querySelector("[data-msg]").textContent = "";
      } else {
        manual = true;
        f.path.focus();
      } // cancelled: the box stays open for typing / pasting
    } catch (err) {
      manual = true;
      f.path.focus();
      back.querySelector("[data-msg]").textContent = `Folder picker: ${err?.message || err}`;
    }
    finally {
      picking = false;
    }
  };
  const browse = back.querySelector("[data-browse]");
  if (browse) browse.onclick = () => pickFolder();
  // A mouse click on an empty path box opens the picker; keyboard focus (Tab) and a filled box keep normal typing / paste.
  f.path.addEventListener("click", () => { if (IN_SHELL && !manual && !f.path.value.trim()) pickFolder(); });
  f.path.addEventListener("input", () => { manual = true; });
  f.onsubmit = async (e) => {
    e.preventDefault();
    const linkId = opts.linkThreadId && f.link?.checked ? opts.linkThreadId : null;
    let p;
    try {
      p = await api("/api/projects", { name: f.name.value.trim(), path: f.path.value.trim() });
    } catch (err) {
      back.querySelector("[data-msg]").textContent = err.message;
      return;
    }
    close();
    if (!linkId) {
      await selectProject(p.id);
      await refreshState();
      toast(`Added ${p.name}`);
      return;
    }
    try {
      await linkThreadToProject(linkId, p, `Added ${p.name} & linked chat`);
    }
    catch (err) {
      await refreshState();
      toast(`Added ${p.name}, but the chat was not linked: ${err.message}`, { error: true });
    }
  };
}

// ==== Message parts — text, footers, undo pills and read-aloud buttons ====
// ------------------------------------------------------------------ markdown (v1.2.3: full 1:1 rendering in render_utils.js)
// v1.2.13: md() is a pure function of its text, and every chat redraw used to convert every message again (about
// 80 ms per redraw in a 500-message chat). Results are remembered per text; the map is simply emptied when it gets big.
const mdCache = new Map();
const MSG_MD_CACHE_MAX = 1500;
const msgMdCache = new Map();
export function md(text) {
  const key = String(text ?? "");
  const hit = mdCache.get(key); if (hit !== undefined) return hit;
  const html = renderMarkdown(text);
  const imgs = [...new Set(inlineImageUrls(String(text || ""), window.location.origin))]; // same-origin only (never other local ports)
  const out = imgs.length ? html + `<div class="thumbs">${imgs.map((u) => `<img class="att-img" src="${esc(withToken(u))}" data-src="${esc(u)}" alt="screenshot" loading="lazy" tabindex="0" role="button" data-tip="Click to view full size · right-click for more">`).join("")}</div>` : html;
  if (mdCache.size >= MSG_MD_CACHE_MAX) mdCache.delete(mdCache.keys().next().value);
  mdCache.set(key, out);
  return out;
}
/** v1.3.0: Bounded per-message markdown memoization keyed by (id, text, at, editedAt, role). */
export function memoMsgMd(m, text) {
  const raw = String(text ?? "");
  const key = `${m?.id ?? ""}\0${m?.role ?? ""}\0${m?.at ?? ""}\0${m?.meta?.editedAt ?? ""}\0${raw}`;
  const hit = msgMdCache.get(key);
  if (hit !== undefined) return hit;
  const out = md(raw);
  if (msgMdCache.size >= MSG_MD_CACHE_MAX) msgMdCache.delete(msgMdCache.keys().next().value);
  msgMdCache.set(key, out);
  return out;
}
/** Pure: find the immediately preceding user message index before replyIndex (or -1). */
export function findPrecedingUserIndex(msgs, replyIndex) {
  const list = Array.isArray(msgs) ? msgs : [];
  for (let i = Math.min(list.length - 1, Number(replyIndex) - 1); i >= 0; i--) {
    if (list[i]?.role === "user") return i;
  }
  return -1;
}
/** Imported user turns go through the wrapper safety net; native messages render as typed. */
// Wrapper-stripping applies to imported USER turns only (assistant replies may legitimately contain "## My request:").
// v1.2.7: imported replies never show raw Codex visualization / citation markers (older imports are cleaned at render time)
const msgText = (m) => (m.role === "user" && m.meta?.imported ? stripImportWrappers(m.text) : m.role === "assistant" && m.meta?.imported ? importedReplyParts(m).text : m.text);
const attSrc = (u) => (String(u).startsWith("/api/") ? withToken(u) : previewUrl(u));
const attHtml = (m) => attachmentsHtml(m.meta?.attachments, { imageSrc: (u) => (String(u).startsWith("/api/") ? withToken(u) : previewUrl(u)) });
/** v1.2.5: small muted footer under every reply: Copy · provider / CLI badge · relative time. */
// v1.2.5: plus the real token / cost pill of that turn when the CLI reported usage (e.g. 1.4k in · 620 out · $0.012)
/**
 * v1.2.5 Wave 3: "View turn diff" + "↩ Undo changes" pills on the assistant turn that changed files (checkpoint).
 * Undo asks inline first (S.cpConfirm) and is itself undoable (the server records a safety checkpoint).
 */
const cpPillsHtml = (m) => {
  const c = m.meta?.checkpoint;
  if (!c?.id) return "";
  const cp = (currentThread()?.checkpoints || []).find((x) => x.checkpointId === c.id) || null;
  const n = cp?.filesChanged ?? c.filesChanged ?? 0;
  const view = `<button type="button" class="cp-pill" data-cp-diff="${esc(c.id)}" data-tip="What changed this turn">View turn diff · ${n} file${n === 1 ? "" : "s"}</button>`;
  if (!cp) return `<div class="cp-pills">${view}</div>`;
  if (cp.revertedAt)
    return `<div class="cp-pills">${view}<span class="cp-pill done" data-tip="These changes were undone">↩ undone</span></div>`;
  if (S.cpConfirm === c.id)
    return `<div class="cp-pills confirm">${view}<span class="cp-ask">Undo ${n} file change${n === 1 ? "" : "s"} from this turn? Your current state is saved first.</span><button type="button" class="cp-pill" data-cp-undo-no>Cancel</button><button type="button" class="cp-pill undo" data-cp-undo-yes="${esc(c.id)}">↩ Undo changes</button></div>`;
  return `<div class="cp-pills">${view}<button type="button" class="cp-pill undo" data-cp-undo="${esc(c.id)}" data-tip="Restore the files this turn touched (asks first)">↩ Undo changes</button></div>`;
};
async function revertCheckpoint(id) {
  const tid = S.threadId;
  S.cpConfirm = null;
  try {
    const r = await api(`/api/threads/${encodeURIComponent(tid)}/checkpoints/${encodeURIComponent(id)}/revert`, { confirm: true });
    // v1.2.26 audit R3: a partial Undo reports the files that could not be restored instead of failing silently
    const failedN = Array.isArray(r.failed) ? r.failed.length : 0;
    toast(`↩ Undone: ${r.restored.length} restored, ${r.removed.length} removed${failedN ? ` — ${failedN} file${failedN === 1 ? "" : "s"} could not be restored (in use?)` : ""}`, failedN ? { error: true } : undefined);
  } catch (e) { toast(e.message, { error: true }); }
  await refreshState();
  if (S.st?.activeProjectId) loadGit();
}
const READ_SPEAKER_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2h2.4l3.1-2.7v9l-3.1-2.7H2.5z"/><path d="M10.7 5.6a3.2 3.2 0 0 1 0 4.8"/><path d="M12.5 3.9a5.6 5.6 0 0 1 0 8.2"/></svg>';
const READ_STOP_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><rect x="4" y="4" width="8" height="8" rx="1.5"/></svg>';
function syncReadAloudButtons(activeId, phase) {
  for (const btn of document.querySelectorAll("[data-readmsg]")) {
    const on = Boolean(activeId && btn.dataset.readId === activeId);
    btn.classList.toggle("reading", on);
    btn.dataset.readPhase = on ? (phase || "speaking") : "";
    btn.setAttribute("aria-pressed", String(on));
    btn.setAttribute("aria-label", on ? "Stop reading aloud" : "Read aloud");
    btn.dataset.tip = on ? (phase === "loading" ? "Loading voice… click to stop" : "Stop reading aloud") : "Read aloud";
    btn.innerHTML = on ? READ_STOP_SVG : READ_SPEAKER_SVG;
  }
}
const readMsgKey = (tid, mi, m) => String(m?.id || `${tid || ""}:${mi}`);
function readBtnHtml(mi, m, tid = S.threadId) {
  const rid = readMsgKey(tid, mi, m);
  const reading = Boolean(S.voice?.readingId && S.voice.readingId === rid);
  const rPhase = reading ? (S.voice.readingPhase || "speaking") : "";
  return `<button type="button" class="mf-btn${reading ? " reading" : ""}" data-readmsg="${mi}" data-read-id="${esc(rid)}" data-read-phase="${esc(rPhase)}" aria-pressed="${reading ? "true" : "false"}" aria-label="${reading ? "Stop reading aloud" : "Read aloud"}" data-tip="${reading ? "Stop reading aloud" : "Read aloud"}">${reading ? READ_STOP_SVG : READ_SPEAKER_SVG}</button>`;
}
const msgFootHtml = (mi, m, badge, { canRegen = false } = {}) => `<div class="msg-foot"><button type="button" class="mf-btn" data-copymsg="${mi}" aria-label="Copy reply" data-tip="Copy reply"><svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="5" y="5" width="8.5" height="8.5" rx="1.6"/><path d="M3 10.5V3.6C3 3 3.5 2.5 4.1 2.5H10.5"/></svg></button>${readBtnHtml(mi, m)}${canRegen ? `<button type="button" class="mf-btn" data-regenmsg="${mi}" aria-label="Regenerate reply" data-tip="Regenerate reply">↻</button>` : ""}${badge}${usagePillHtml(m.usage)}${footTimeHtml(m.at)}</div>`;

// ==== Chat scrolling — follow the end, remember the spot, never move the view by surprise ====
const chatScroll = $("#chatScroll");
// v1.2.29 Antigravity-style breathing room: #chatList has a tall padding-bottom (styles.css) so the newest message can
// be scrolled up to the middle of the view. Stick-to-bottom pins to the content end (newest message just above the
// composer, 16 px gap) and counts "anywhere at or below the content end" as stuck. Cached; the padding is vh-based, so
// the cache resets whenever the window or the chat scroller changes size.
// v1.2.34: the cushion is sized from the real scroller height (--chat-cushion, no 460 px cap) and the pin rests the
// newest message 40 % of the view above the composer on tall views (chat_rest.js); chatTail() = the room below that pin.
let chatTailPx = null;
let chatCushionH = -1;
const syncChatCushion = () => {
  const h = chatScroll.clientHeight;
  if (h === chatCushionH) return;
  chatCushionH = h;
  chatTailPx = null;
  if (h > 0) $("#chatList").style.setProperty("--chat-cushion", `${chatRestMetrics(h).cushion}px`);
};
const chatTail = () => { syncChatCushion(); return (chatTailPx ??= chatScroll.clientHeight > 0 ? chatRestMetrics(chatScroll.clientHeight).tail : Math.max(0, (parseFloat(getComputedStyle($("#chatList")).paddingBottom) || 0) - 16)); };
addEventListener("resize", () => {
  chatTailPx = null;
  syncChatCushion();
});
syncChatCushion();
let stickBottom = true;
let chatAtEnd = true; // exactly at the content end (a settled pin): a reflow keeps it there, like the old max-scroll clamp did
let chatLastTop = 0;
// v1.3.29 smart auto-scroll: follow new / streaming content only while the reader sits at the end; any scroll up stops it
const chatFollow = createChatFollow();
const chatMetrics = () => ({ scrollHeight: chatScroll.scrollHeight, scrollTop: chatScroll.scrollTop, clientHeight: chatScroll.clientHeight, tail: chatTail() });
/** content grew while following: rest the newest message at the pin (true when the view moved) */
const followChatEnd = () => {
  if (chatRestoring || !followToEnd(chatScroll, chatFollow, { tail: chatTail })) return false;
  chatLastTop = chatScroll.scrollTop;
  chatAtEnd = true;
  return true;
};
chatScroll.addEventListener("scroll", () => {
  if (chatScroll.clientHeight) chatFollow.onScroll(chatMetrics());
  const g = chatScroll.scrollHeight - chatTail() - chatScroll.scrollTop - chatScroll.clientHeight;
  stickBottom = g < 60;
  // only a real move re-decides "at the end" (a layout change can fire scroll with the same scrollTop before the
  // ResizeObserver below gets to re-anchor)
  if (Math.abs(chatScroll.scrollTop - chatLastTop) >= 1) {
    chatLastTop = chatScroll.scrollTop;
    chatAtEnd = Math.abs(g) <= 2;
  }
  updateNewPill();
  queueChatScrollSave();
});
// ---- v1.2.34 per-thread scroll memory: the top visible message + offset, saved (debounced) as the user scrolls and
// flushed when the thread changes; restored when the thread opens again (also after a restart). A thread left at its
// end (or never scrolled) forgets its spot and opens at the 40 % rest position.
let chatScrollSaveT = 0;
let chatRestoring = null; // { cancel } while a restore re-applies over the first frames
let pendingChatRestore = null; // { threadId, entry } when the anchor message is not rendered yet
function chatAnchorNow() {
  const top = chatScroll.getBoundingClientRect().top;
  const items = [];
  for (const el of $("#chatList").children) {
    const mi = Number(el.dataset?.mi);
    if (!el.dataset?.mi || !Number.isInteger(mi)) continue;
    const r = el.getBoundingClientRect();
    items.push({ mi, top: r.top - top, height: r.height });
    if (r.top - top > chatScroll.clientHeight) break;
  }
  return captureChatAnchor(items);
}
function saveChatScrollNow(threadId = chatRendered.threadId) {
  clearTimeout(chatScrollSaveT);
  chatScrollSaveT = 0;
  if (!threadId || threadId !== chatRendered.threadId || chatRestoring || !chatScroll.clientHeight)
    return; // a hidden chat measures 0
  const g = chatScroll.scrollHeight - chatTail() - chatScroll.scrollTop - chatScroll.clientHeight;
  stickBottom = Math.abs(g) <= 6; // only exact 40 % rest clears saved spot; scrolling further into the cushion (g < -6) IS remembered
  saveThreadScroll(threadId, stickBottom ? null : chatAnchorNow());
}
function queueChatScrollSave() {
  if (chatRestoring || !chatRendered.threadId) return;
  clearTimeout(chatScrollSaveT);
  chatScrollSaveT = setTimeout(() => saveChatScrollNow(), 250);
}
addEventListener("pagehide", () => saveChatScrollNow());
/** Put the thread back at its saved spot; false when the anchor message is not in the list (caller pins instead). */
function restoreChatScroll(entry) {
  const find = () => $("#chatList").querySelector(`:scope > [data-mi="${entry.mi}"]`);
  if (!find()) return false;
  chatRestoring?.cancel();
  unpinChat?.();
  unpinChat = null;
  let n = 0;
  let stopped = false;
  const STOP = ["wheel", "pointerdown", "keydown", "touchstart"];
  const cancel = () => { if (stopped) return; stopped = true; chatRestoring = null; for (const k of STOP) chatScroll.removeEventListener(k, cancel); updateNewPill(); };
  const apply = () => {
    const el = find();
    if (stopped || !el) {
      cancel();
      return;
    }
    const t = anchorScrollTop(chatScroll.scrollTop, el.getBoundingClientRect().top - chatScroll.getBoundingClientRect().top, entry.off);
    if (Math.abs(chatScroll.scrollTop - t) > 1) {
      chatScroll.scrollTop = t;
      chatFollow.noteProgrammatic(chatScroll.scrollTop);
    }
    chatLastTop = chatScroll.scrollTop;
    const g = chatScroll.scrollHeight - chatTail() - chatScroll.scrollTop - chatScroll.clientHeight;
    stickBottom = g < 60;
    chatAtEnd = Math.abs(g) <= 2;
    if (++n >= 8) {
      if (isAtBottom(chatMetrics())) chatFollow.engage();
      cancel();
    } else requestAnimationFrame(apply); // content-visibility estimates above settle over a few frames
  };
  for (const k of STOP) chatScroll.addEventListener(k, cancel, { passive: true });
  chatRestoring = { cancel };
  stickBottom = false; chatAtEnd = false; chatFollow.release(); // a ResizeObserver re-anchor must not yank the view to the end mid-restore
  requestAnimationFrame(apply);
  return true;
}
// a re-wrap / resize / late-loading image changes heights without a scroll event: re-anchor a reader who sat at the end
const keepChatEnd = () => {
  if (followChatEnd()) return; // v1.3.29: streaming growth / late images follow a reader who sits at the end
  if (!chatAtEnd) return;
  const t = Math.max(0, chatScroll.scrollHeight - chatScroll.clientHeight - chatTail());
  // never pull down a user who scrolled the newest message higher into the cushion (moved since the last known spot);
  // a list that only got shorter (re-wrap) leaves scrollTop where it was and is re-anchored
  if (chatScroll.scrollTop > t + 2 && Math.abs(chatScroll.scrollTop - chatLastTop) >= 1) return;
  if (Math.abs(chatScroll.scrollTop - t) > 1) {
    chatScroll.scrollTop = t;
    chatLastTop = chatScroll.scrollTop;
    stickBottom = true;
  }
};
if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => { chatTailPx = null; syncChatCushion(); keepChatEnd(); }).observe(chatScroll);
  new ResizeObserver(keepChatEnd).observe($("#chatList"));
}
// v1.2.34 feathered reading column: follows the messages, never the empty room below them
const chatBackdrop = createChatBackdrop({ scroller: chatScroll, list: $("#chatList"), options: () => ({ on: appearance.chatBackdrop !== false, feather: appearance.chatBackdropFeather, widthPct: appearance.chatBackdropWidth }) });
// v1.2.13: stick-to-bottom re-pins for a few frames while content-visibility estimates settle (pinToBottom); an
// explicit jump (Ctrl+K hit, Turn Scrubber) or any user wheel / press / key cancels it.
let unpinChat = null;
// v1.2.34 zero surprise scrolling: only the user's own actions (open a chat, send, answer a card) move the view, so a
// background render (force = false) does nothing here. A reply that lands out of view raises the new-messages pill.
function scrollChat(force = false) {
  if (!force) { requestAnimationFrame(() => requestAnimationFrame(updateNewPill)); return; }
  chatFollow.engage(); // v1.3.29: send / open a chat at its newest message = follow again
  requestAnimationFrame(() => {
    unpinChat?.();
    unpinChat = pinToBottom(chatScroll, { tail: chatTail });
    // the pin's own move: late height changes above (content-visibility) re-anchor instead of reading as "scrolled away"
    if (chatScroll.clientHeight) {
      chatLastTop = chatScroll.scrollTop;
      chatAtEnd = true;
    }
  });
  setTimeout(updateNewPill, 220); // after the pin settled
}
const unseenFrom = new Map(); // threadId -> number of messages already seen when the first unseen reply arrived
const chatPills = createChatPills($("#composerWrap"), { onJump: () => jumpToNewest() });
function unseenIndex() {
  const from = unseenFrom.get(S.threadId);
  return from == null ? -1 : newestUnseen(S.st?.messages?.[S.threadId], from);
}
/** Show the pill while the first line of the newest unseen reply is still below the view; forget it once seen. */
function updateNewPill() {
  const h = chatScroll.clientHeight;
  if (!h || chatRestoring) return;
  const mi = unseenIndex();
  const el = mi < 0 ? null : $("#chatList").querySelector(`:scope > [data-mi="${mi}"]`);
  const seen = !el || firstLineSeen((el.getBoundingClientRect().top - chatScroll.getBoundingClientRect().top) / cssZoom(chatScroll), h);
  if (seen) unseenFrom.delete(S.threadId);
  chatPills.showNew(!seen);
}
/** Pill click: the first line of the newest message at the 40 % rest height. */
function jumpToNewest() {
  const mi = unseenIndex();
  if (mi < 0) {
    chatPills.showNew(false);
    return;
  }
  unseenFrom.delete(S.threadId);
  chatPills.showNew(false);
  restoreChatScroll({ mi, off: -Math.round(jumpTopPx(chatScroll.clientHeight) * cssZoom(chatScroll)) });
}
// v1.2.10 Chat Turn Scrubber: history rail in the chat column's left margin (hover = preview, click = jump to the turn)
const turnScrubber = createTurnScrubber({
  host: $("#view-chat"), scroller: chatScroll, list: $("#chatList"),
  getMessages: () => (S.threadId ? (S.st?.messages?.[S.threadId] || []) : []),
  textOf: (m) => msgText(m), threadKey: () => S.threadId || "", hiddenMis: hiddenChoiceAnswerIndexes, // v1.3.9
  isBusy: () => isResizing(), onIdle: (fn) => onResizeEnd(fn), tail: chatTail, // v1.2.13: no per-turn re-measure mid divider-drag
});
for (const k of ["pointerdown", "keydown"])
  turnScrubber.el.addEventListener(k, () => unpinChat?.()); // a rail jump wins over stick-to-bottom
const chatSearch = createChatSearch({ bar: $("#chatFind"), list: $("#chatList"), triggerBtn: $("#btnChatFind") });
const workerById = (id) => (S.st?.workers || []).find((w) => w.id === id) || null;
const expandedWorkerCards = new Set(); // session-only: worker bubbles start closed by default and return to closed on reload

function workerCard(w, text, { live = false, usage = null, meta = null } = {}) {
  const pid = w?.providerId || "";
  // v1.2.6: a Direct model bee shows its friendly model label, never the raw direct_... worker id
  // v1.2.15: a hive bee shows its short name ("Fix bee 2"), never the raw w_... id (kept in data-card / the tooltip)
  const name = w?.modelLabel || (w?.role === "direct" ? (w?.name || w?.model || "Direct model") : beeDisplayName(w));
  const el = w?.startedAt ? fmtElapsed((w.endedAt || Date.now()) - w.startedAt) : (Number(meta?.durationMs) > 0 ? fmtElapsed(meta.durationMs) : "");
  const key = w?.id || name;
  const status = w?.status && w.status !== "working" ? ` · ${w.status}` : "";
  const actHtml = !live && meta ? stepsHtml(meta) : "";
  return `<div class="wcard${expandedWorkerCards.has(key) ? "" : " collapsed"}" style="--wc:${esc(providerColor(pid))}" data-card="${esc(key)}">
    <div class="wcard-h"><svg><use href="#i-bee"/></svg><span class="wcard-name"${w?.id ? ` data-tip="${esc(w.id)}"` : ""}>${esc(name)}</span>${pid ? `<span class="cli-badge" data-cli="${esc(cliIconKey(pid))}">${cliBadgeHtml(cliIconKey(pid), appearance.cliIcons, { size: 14 })}</span>` : ""}<span class="wcard-prov">${esc(longName(pid))}</span><span class="wcard-time" data-elapsed="${esc(w?.status === "working" ? w.startedAt : "")}">${esc(el)}${esc(status)}</span>${usagePillHtml(usage)}</div>
    <div class="wcard-b">${live ? `<div>${esc(w?.task || "")}</div>` : ""}${actHtml}${md(text)}</div></div>`;
}

// ------------------------------------------------------------------ v1.2.7 inline visualizations (sandboxed iframes)
// Each <figure class="viz"> gets its iframe src from POST /api/file/viz-urls (per-file token; deleted / disallowed files
// show the fallback instead). The page inside reports its height via postMessage; heights are remembered per file so a
// re-render never jumps.
const vizUrls = new Map(); // path -> { ok, url } | { ok: false, error }
const vizHeights = new Map(); // path -> last reported px height
async function hydrateViz(root) {
  const figs = [...root.querySelectorAll("figure.viz[data-viz-path]")];
  if (!figs.length) return;
  const need = [...new Set(figs.map((f) => f.dataset.vizPath).filter((p) => !vizUrls.has(p)))];
  if (need.length) {
    try { const r = await api("/api/file/viz-urls", { paths: need }); for (const p of need) vizUrls.set(p, r.items?.[p] || { ok: false, error: "unavailable" }); }
    catch (e) { for (const p of need) vizUrls.set(p, { ok: false, error: e.message, retry: true }); }
  }
  const theme = document.body.dataset.palette === "light" ? "&theme=light" : "";
  for (const f of figs) {
    if (!f.isConnected) continue;
    const info = vizUrls.get(f.dataset.vizPath);
    const frame = f.querySelector("iframe.viz-frame");
    if (info?.ok && frame && !frame.getAttribute("src")) frame.setAttribute("src", `${info.url}${theme}`);
    else if (!info?.ok) {
      f.classList.add("viz-gone");
      if (frame) frame.remove();
      const miss = f.querySelector(".viz-missing"); if (miss) { miss.hidden = false; if (info?.status !== 404 && info?.error) miss.textContent = `Visualization unavailable: ${info.error}`; }
      // A request that failed is forgotten, so the next redraw asks again. A real refusal stays remembered.
      if (info?.retry) vizUrls.delete(f.dataset.vizPath);
    }
  }
}
window.addEventListener("message", (e) => {
  const h = Number(e.data?.h);
  if (!e.data || e.data.hmdViz !== 1 || !Number.isFinite(h)) return;
  for (const fr of document.querySelectorAll("iframe.viz-frame")) {
    if (fr.contentWindow !== e.source) continue; // only our own sandboxed frames, matched by window identity
    const px = Math.max(80, Math.min(1600, Math.ceil(h))); // no "+ 2": 100vh pages must never creep up
    fr.style.height = `${px}px`;
    const p = fr.closest("figure.viz")?.dataset.vizPath;
    if (p) vizHeights.set(p, px);
  }
});

function isChoiceReadOnly(t) {
  if (!t) return true;
  if (t.importedFrom || t.importedKey || t.readOnly === true) return true;
  const mode = t.permissionMode || S.st?.safety?.defaultPermissionMode || "turbo";
  return mode === "readonly";
}

// ==== Chat view — build all parts, then replace only the ones that changed ====
let chatRendered = { threadId: null, count: 0, sigs: [] };
function renderChat(force = false) {
  S.voice?.onThreadChange?.(S.threadId || null);
  renderWatchAgent(); // v2.4.1: the pill follows the thread in view
  const list = $("#chatList");
  // v2.4.2 DAT-08: an inactive thread from a compact snapshot holds only a tail; never render (or index) a partial list
  if (S.threadId && !threadMessagesLoaded(S.threadId)) { list.innerHTML = `<div class="muted" data-chat-loading>Loading chat…</div>`; ensureThreadMessages(S.threadId); return; }
  const msgs = S.threadId ? (S.st?.messages?.[S.threadId] || []) : [];
  const thr = currentThread();
  const latestChoiceId = isChoiceReadOnly(thr) ? null : latestChoiceCardId(msgs);
  const me = S.st?.settings?.displayName || "You";
  const html = [];
  const hiddenMis = hiddenChoiceAnswerIndexes(msgs); // v1.3.9: a choice-card answer shows only as the card's ✓ pill
  // v2.4.5: one forward pass carries the preceding user index (hidden turns still count, exactly like
  // the pure findPrecedingUserIndex helper), so assistant-heavy threads no longer scan backwards per message (O(N^2)).
  const prevUser = precedingUserIndexes(msgs);
  msgs.forEach((m, mi) => {
    if (hiddenMis.has(mi)) return;
    if (m.role === "user") {
      // v1.2.5 (Antigravity layout): right-aligned rounded bubble, no name / avatar header; image attachments are square
      // tiles perched above the bubble, other files stay compact chips inside it. Full time on hover.
      const att = userAttachmentsHtml(m.meta?.attachments, { imageSrc: attSrc, large: Boolean(m.meta?.imported) });
      const when = Number(m.at) > 0 ? ` data-tip="${esc(`${me} · ${formatMsgTimeFull(m.at)}`)}"` : "";
      if (S.editing && S.editing.threadId === S.threadId && S.editing.index === mi) {
        // v1.2.5 Edit & Resend: inline edit box in place of the bubble
        const edAtts = Array.isArray(S.editing.attachments) ? S.editing.attachments : [];
        const edChips = edAtts.length ? edAtts.map((a, i) => chipHtml(a, i)).join("") : "";
        html.push(`<div class="msg user editing" data-mi="${mi}"><form class="msg-edit-form" data-edit-form="${mi}"><textarea class="msg-edit-ta" rows="3" spellcheck="false" data-hmd-spell aria-label="Edit your message">${esc(S.editing.text)}</textarea><div class="attach-row edit-att"${edAtts.length ? "" : " hidden"}>${edChips}</div><div class="mef-row"><button type="button" class="btn ghost sm" data-edit-pick aria-label="Attach image" data-tip="Attach image">+ Image</button><input type="file" data-edit-file accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden><span class="mef-hint">${currentThread()?.importedFrom ? "Forks into a new Hivemind chat (the imported chat stays untouched); everything after this message is replaced there." : "Everything after this message is replaced by Queen Bee's new answer."}</span><button type="button" class="btn sm" data-edit-cancel>Cancel</button><button type="submit" class="btn sm primary">Save &amp; Resend</button></div></form></div>`);
        return;
      }
      const edited = m.meta?.edited ? `<span class="msg-edited" data-tip="Edited and resent">edited</span>` : "";
      const refChips = Array.isArray(m.meta?.localFiles) && m.meta.localFiles.length
        ? `<div class="msg-ref-row">${m.meta.localFiles.map((f) => `<span class="chip chip-ref" data-tip="${esc(f.path)}"><span class="chip-ico" aria-hidden="true">${localRefIcon(f.category)}</span><span>${esc(f.name)}</span>${f.size > 0 ? `<span class="chip-note">${esc(formatBytes(f.size))}</span>` : ""}</span>`).join("")}</div>`
        : "";
      html.push(`<div class="msg user" data-mi="${mi}">${routedPillHtml(m.meta?.routed)}${att.tiles}<div class="msg-body msg-bubble"${when}>${memoMsgMd(m, msgText(m))}${att.chips}${refChips}</div><div class="msg-user-tools">${edited}<button type="button" class="mf-btn msg-edit-btn" data-edit-msg="${mi}" aria-label="Edit &amp; Resend" data-tip="Edit &amp; Resend">✎</button></div></div>`);
    } else if (m.role === "queen") {
      // v1.2.5: borderless left-aligned reply; who answered sits in the small footer, not a header
      const prov = m.meta?.providerId && m.meta.providerId !== "fable" ? longName(m.meta.providerId) : "Fable 5.2 High";
      const badge = `<span class="mf-who queen"><svg><use href="#i-bee"/></svg>Queen Bee · ${queenTierBadge(m.meta, prov)}${m.meta?.review ? (m.meta?.failureReview ? " · failure review" : " · review") : ""}</span>`;
      const canRegen = prevUser[mi] >= 0;
      html.push(`<div class="msg queen" data-mi="${mi}"><div class="msg-body">${stepsHtml(m.meta)}${memoMsgMd(m, m.text)}${stepChecklistHtml(m)}</div>${msgFootHtml(mi, m, badge, { canRegen })}</div>`);
      const pills = cpPillsHtml(m); // v1.2.5 Wave 3: this turn changed files -> View turn diff / ↩ Undo changes row
      if (pills) html.push(`<div class="msg queen cp-row" data-mi="${mi}">${pills}</div>`);
    } else if (m.role === "assistant") {
      // v1.2 imported CLI chat turn (Claude Code / Codex / Antigravity)
      const src = m.meta?.source || "";
      const label = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" }[src] || SOURCE_BADGE[src] || "Assistant";
      // v1.2.4: signature CLI badge (or the user's custom icon, rendered only as <img src="data:...">); v1.2.5: in the footer
      const badge = `<span class="mf-who"><div class="avatar cli" data-cli="${esc(cliIconKey(src))}">${cliBadgeHtml(cliIconKey(src), appearance.cliIcons, { size: 14, title: label })}</div>${esc(label)} · imported</span>`;
      // v1.2.7: inline sandboxed visualizations + the "Created / Edited N files" card under the reply
      const rp = importedReplyParts(m);
      const canRegen = prevUser[mi] >= 0;
      html.push(`<div class="msg queen imported" data-mi="${mi}"><div class="msg-body">${stepsHtml(m.meta)}${vizFramesHtml(rp.visualizations.filter((v) => v.lead), { heightOf: (p) => vizHeights.get(p) })}${md(rp.text)}${vizFramesHtml(rp.visualizations.filter((v) => !v.lead), { heightOf: (p) => vizHeights.get(p) })}${attHtml(m)}${fileChangesHtml(m.meta?.fileChanges)}</div>${msgFootHtml(mi, m, badge, { canRegen })}</div>`);
    } else if (m.role === "system" && m.meta?.permission) {
      html.push(permissionCardHtml(m, mi)); // v1.2.15 inline approval card (Allow once / Always / Deny)
    } else if (m.role === "system" && m.meta?.questions) {
      const canChange = Boolean(latestChoiceId && m.id === latestChoiceId && m.meta.questions.status === "answered");
      html.push(choiceCardHtml(m, mi, { canChange })); // slim status or compact answered summary; interactive panel docks above composer
    } else if (m.role === "system" && m.meta?.appAction) {
      html.push(appActionCardHtml(m, { threadId: S.threadId })); // v2.10.0 (ACT-03) Apply / Dismiss / Undo
    } else if (m.role === "system" && m.meta?.askQueen) {
      html.push(askQueenHtml(m, { threadId: S.threadId }));
    } else if (m.role === "system" && m.meta?.unsupportedModel) {
      // v2.5.0 (MOD-01): the CLI rejected an auto-promoted model; offer "Retry with <model>" as a click — never an auto-retry
      const um = m.meta.unsupportedModel;
      // a click re-sends that run's prompt as a NEW message with the suggested model (POST /retry-model) — never edit-resend
      const umBtn = um.retryModel && !um.retried ? `<div class="ext-actions"><button type="button" class="btn sm primary" data-retry-unsupported="${mi}" data-tip="Re-send that prompt as a new message with ${esc(um.retryModel)}; later messages are kept">${esc(um.suggestion || "Retry")}</button></div>` : "";
      html.push(`<div class="msg" data-mi="${mi}"><div class="avatar sys">!</div><div class="msg-head muted">System${msgTimeHtml(m.at)}</div><div class="msg-body muted">${md(m.text)}${umBtn}</div></div>`);
    } else if (m.role === "system" && m.meta?.projectWizard) {
      html.push(`<div class="msg queen" data-mi="${mi}"><div class="msg-body">${md(m.text)}${attHtml(m)}</div></div>`); // v2.7.0 the opening note of a guided project
    } else if (m.role === "system" && m.meta?.imported) {
      html.push(`<div class="msg-omitted" data-mi="${mi}">${esc(m.text)}</div>`);
    } else if (m.role === "worker" && m.meta?.direct === true) {
      // v1.2.6 Direct model reply: a plain chat reply; the footer names the exact CLI + model + effort that answered
      const key = cliIconKey(m.meta.providerId || "");
      const eff = { low: "Low", medium: "Med", high: "High", xhigh: "Extra" }[m.meta.effort] || "";
      const badge = `<span class="mf-who direct" style="--wc:${esc(providerColor(m.meta.providerId || ""))}"><span class="cli-badge" data-cli="${esc(key)}">${cliBadgeHtml(key, appearance.cliIcons, { size: 14 })}</span>${esc([m.meta.modelLabel || m.meta.model || longName(m.meta.providerId || ""), eff].filter(Boolean).join(" · "))}<span class="direct-tag">Direct</span>${m.meta.stopped ? " · stopped" : ""}</span>`;
      const canRegen = prevUser[mi] >= 0;
      html.push(`<div class="msg queen direct" data-mi="${mi}"><div class="msg-body">${stepsHtml(m.meta)}${memoMsgMd(m, m.text)}${attHtml(m)}</div>${msgFootHtml(mi, m, badge, { canRegen })}</div>`);
      const pills = cpPillsHtml(m);
      if (pills) html.push(`<div class="msg queen cp-row" data-mi="${mi}">${pills}</div>`);
    } else if (m.role === "worker") {
      const w = workerById(m.meta?.workerId) || { id: m.meta?.workerId, name: m.meta?.worker, providerId: m.meta?.providerId, status: m.meta?.blocked ? "blocked" : m.meta?.ok ? "done" : m.meta?.stopped ? "stopped" : "failed" };
      html.push(`<div class="msg" data-mi="${mi}"><div></div>${workerCard(w, m.text, { usage: m.usage, meta: m.meta })}</div>`);
    } else {
      html.push(`<div class="msg" data-mi="${mi}"><div class="avatar sys">!</div><div class="msg-head muted">System${msgTimeHtml(m.at)}</div><div class="msg-body muted">${md(m.text)}</div>${cpPillsHtml(m)}</div>`);
    }
  });
  // live workers of this thread (streaming output)
  const carded = new Set(msgs.filter((m) => m.role === "worker").map((m) => m.meta?.workerId));
  for (const w of (S.st?.workers || []).filter((x) => x.threadId === S.threadId && x.status === "working" && (x.role === "worker" || x.role === "direct") && !carded.has(x.id))) {
    html.push(`<div class="msg"><div></div>${workerCard(w, (S.live.get(w.id) || "").slice(-1200) || "_working…_", { live: true })}</div>`);
  }
  // v2.3 (BRW-04): inline approval cards for agent browser actions (new site, password field, download, purchase)
  for (const card of S.browserApprovals.values())
    if (!card.threadId || card.threadId === S.threadId) html.push(browserApprovalCardHtml(card));
  if (S.threadId) html.push(...pivotCard.cards(S.threadId)); // v2.9.0 proof gate
  if (S.threadId) html.push(...studioCards.cards(S.threadId)); // v2.6.0 Honey Climb / Ever-Buzz / file picker / finished job
  const plan = currentThread()?.pendingApproval;
  if (plan) html.push(`<section class="approval-card"><strong>Review planned work</strong><p>${esc(plan.summary)}</p><ol>${plan.items.map(it => `<li><b>${esc(it.provider || it.taskType)}</b> · ${esc(it.task)}</li>`).join("")}</ol>${plan.plannedOps?.ops?.length ? `<pre>${esc(JSON.stringify(plan.plannedOps.ops, null, 2))}</pre>` : ""}<button data-plan="${esc(plan.id)}" data-decision="approve">✓ Approve &amp; Run</button><button data-plan="${esc(plan.id)}" data-decision="reject">✕ Reject</button></section>`);
  // v1.2.13: animated indicator; the elapsed timer + live activity line are filled by tickTyping() (own text nodes only)
  const typing = typingHtml(S.threadId);
  if (typing) html.push(typing);
  if (!html.length) html.push(`<div class="empty">${S.threadId ? "Ask Queen Bee anything — or type <b>/</b> for worker shortcuts." : "Create a thread with <b>+ New chat</b> to start chatting."}</div>`);
  // v1.2.7: background state refreshes must not flash / reload inline charts. Each html part is one top-level node;
  // nodes whose markup (viz iframe heights ignored) is unchanged are kept as-is, so their iframes never reload.
  const sigs = html.map(chatPartSig);
  // v1.2.34: a thread change saves the outgoing thread's spot first (its messages are still in the list)
  const switched = chatRendered.threadId !== S.threadId;
  if (switched) { chatRestoring?.cancel(); if (chatRendered.threadId) saveChatScrollNow(chatRendered.threadId); pendingChatRestore = S.threadId ? { threadId: S.threadId, entry: readThreadScroll(S.threadId) } : null; }
  // v1.2.34: what arrived while this thread is open (a thread opens with everything seen, unless it is marked unread)
  const replies = !switched && S.threadId && newestUnseen(msgs, chatRendered.count) >= 0;
  const followNow = !switched && !force && !chatRestoring && chatFollow.following; // v1.3.29: reader sits at the end
  if (replies && !followNow) { if (!unseenFrom.has(S.threadId)) unseenFrom.set(S.threadId, chatRendered.count); unpinChat?.(); chatAtEnd = false; }
  if (switched && S.threadId && msgs.length && thr?.unread && !unseenFrom.has(S.threadId) && pendingChatRestore?.entry)
    unseenFrom.set(S.threadId, msgs.length - 1);
  if (switched) chatPills.showNew(false);
  const prev = !force && chatRendered.threadId === S.threadId && list.children.length === chatRendered.sigs.length ? chatRendered.sigs : null;
  // Measured before the list changes: afterwards nobody knows where the reader was.
  const keepAnchor = !switched && !force && !pendingChatRestore && chatScroll.clientHeight ? chatAnchorNow() : null;
  const keepTop = !switched && !force && !pendingChatRestore ? chatScroll.scrollTop : null;
  let domMutated = !prev;
  if (!prev) list.innerHTML = html.join("");
  else {
    // v1.2.34: patch ONLY indices whose signature changed in-place (never nuke all trailing messages when an earlier
    // node updates, which collapsed content-visibility heights and yanked scrollTop down).
    const common = Math.min(sigs.length, prev.length);
    for (let i = 0; i < common; i++) {
      if (sigs[i] === prev[i]) continue;
      const tpl = document.createElement("template");
      tpl.innerHTML = html[i];
      const nextEl = tpl.content.firstElementChild;
      if (nextEl && list.children[i]) {
        list.children[i].replaceWith(nextEl);
        domMutated = true;
      }
    }
    if (html.length > prev.length) {
      if (!switched) chatAtEnd = false;
      list.insertAdjacentHTML("beforeend", html.slice(prev.length).join(""));
      domMutated = true;
    } else if (html.length < prev.length) {
      if (!switched) chatAtEnd = false;
      while (list.children.length > html.length) list.lastElementChild.remove();
      domMutated = true;
    }
    if (!switched && typing && domMutated) chatAtEnd = false;
  }
  chatRendered = { threadId: S.threadId, count: msgs.length, sigs: list.children.length === sigs.length ? sigs : [] };
  patchStepCards(list, msgs); // v1.2.34: step status changes land in place
  if (domMutated) enhanceLongBlocks(list); // v2.0.0 Int 4A: fold > 40-line blocks into native <details>
  // v1.2.34: refresh relative footer timestamps ("1m ago" -> "2m ago") as text nodes in-place without replacing DOM nodes
  for (const tsEl of list.querySelectorAll(".msg-time[data-at]")) {
    const nextTxt = relTime(Number(tsEl.dataset.at));
    if (nextTxt && tsEl.textContent !== nextTxt) tsEl.textContent = nextTxt;
  }
  hydrateViz(list);
  tickTyping();
  // v1.2.34: a remembered spot wins over the rest pin (kept pending until its message is rendered, e.g. at boot)
  const pend = pendingChatRestore && pendingChatRestore.threadId === S.threadId ? pendingChatRestore : null;
  if (followNow && !pend) { if (domMutated) followChatEnd(); } // v1.3.29: new / streamed content lands in view
  else if (!switched && !force && !pend && domMutated && keepTop != null && Math.abs(chatScroll.scrollTop - keepTop) > 2) {
    if (!(keepAnchor && restoreChatScroll(keepAnchor))) chatScroll.scrollTop = keepTop;
  }
  if (pend?.entry && restoreChatScroll(pend.entry)) pendingChatRestore = null;
  else { if (pend && (!pend.entry || msgs.length)) pendingChatRestore = null; scrollChat(force || Boolean(pend)); }
  turnScrubber.update();
  chatSearch.refresh();
  renderChoiceDock(force);
  renderChatPanes();
  restoreEditFocus();
  spellMarks.scan(); // v1.3.26: a re-rendered Edit & Resend box / new split-pane chat box gets its underline layer
  renderStopButton();
}
/** v1.2.13 / v1.2.15: the live "thinking" indicator for a thread ("" when idle). Main chat and split-out panes share it. */
function typingHtml(tid) {
  const th = tid ? S.thinking.get(tid) : null;
  if (!th) return "";
  const t = S.st?.threads?.find((x) => x.id === tid);
  const label = th === "direct" ? `${esc(t?.directModel?.label || "Direct model")} is replying` : `Queen Bee is ${th === "review" ? "reviewing worker results" : "thinking"}`;
  return `<div class="typing" data-typing role="status"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span><span class="typing-label">${label}</span><span class="typing-time" data-typing-time></span><span class="typing-act" data-typing-act></span></div>`;
}
// v1.2.13 live thinking indicator: once a second (and on every Queen / Direct tool event) only the timer and the
// activity text nodes are updated - the chat itself is never re-rendered for it. v1.2.15: every indicator on screen
// (main chat + split-out chat panes), each for its own thread.
function tickTyping() {
  for (const el of document.querySelectorAll("[data-typing]")) {
    const tid = el.closest("[data-chat-thread]")?.dataset.chatThread || S.threadId; // a split-out pane names its thread
    const since = S.thinkingSince.get(tid);
    const time = since ? formatElapsed(Date.now() - since) : "";
    const act = S.activity.get(tid) || "";
    const t = el.querySelector("[data-typing-time]");
    const a = el.querySelector("[data-typing-act]");
    if (t && t.textContent !== time) t.textContent = time;
    if (a && a.textContent !== act) a.textContent = act;
  }
}
setInterval(tickTyping, 1000);
/** v2.6.2: a turn the UI starts itself (Regenerate) shows the indicator at once, before the server's first event. */
function setThinking(threadId, phase) { noteThinking(threadId, phase); S.thinkingSince.set(threadId, Date.now()); S.activity.delete(threadId); }
/** Every change is numbered, so a snapshot that was requested earlier can neither end nor revive the indicator. */
function noteThinking(threadId, phase) {
  S.thinking.set(threadId, phase);
  thinkSeen.set(threadId, ++busySeq);
}
function clearThinking(threadId) {
  thinkSeen.set(threadId, ++busySeq);
  S.thinking.delete(threadId);
  S.thinkingSince.delete(threadId);
  S.activity.delete(threadId);
}

// ---- v1.2.5 Edit & Resend (hover ✎ or right-click a user message)
function startEdit(index) {
  const m = (S.st?.messages?.[S.threadId] || [])[index];
  if (!m || m.role !== "user") return;
  if (S.busy.has(S.threadId)) {
    toast("Queen Bee is still working on this thread — wait for her to finish first", { ms: 2400 });
    return;
  }
  S.editing = { threadId: S.threadId, index, text: msgText(m), attachments: [], sel: null, focus: true };
  setTab("chat");
  renderChat();
}
function renderEditAttachments() {
  if (!S.editing || S.editing.threadId !== S.threadId) return;
  const row = $(`#chatList [data-edit-form="${S.editing.index}"] .edit-att`);
  if (row) renderAttachmentRow(row, S.editing.attachments);
}
function restoreEditFocus() {
  if (!S.editing || S.editing.threadId !== S.threadId) return;
  const ta = $(`#chatList [data-edit-form="${S.editing.index}"] textarea`);
  if (!ta) return;
  if (!S.editing.focus) return;
  ta.focus({ preventScroll: true });
  const [a, b] = S.editing.sel || [ta.value.length, ta.value.length];
  try { ta.setSelectionRange(a, b); } catch { /* detached */ }
  ta.style.height = "auto";
  ta.style.height = `${Math.min(320, ta.scrollHeight + 2)}px`;
}
async function submitEdit() {
  const ed = S.editing;
  if (!ed) return;
  if (!await waitPendingAttachments(ed.attachments || [])) return;
  const text = String(ed.text || "").trim();
  if (!text) {
    toast("The message cannot be empty", { error: true });
    return;
  }
  try {
    const atts = outgoingAttachments(ed.attachments || []);
    const r = await api(`/api/threads/${encodeURIComponent(ed.threadId)}/edit-resend`, { index: ed.index, text, ...(atts.length ? { attachments: atts } : {}) });
    // v1.2.30: editing a message of an imported CLI chat forks it into a new native chat (the import stays untouched)
    S.editing = null; await refreshState(); openForkedThread(r); scrollChat(true);
  } catch (e) { toast(e.message, { error: true }); }
}
$("#chatList").addEventListener("paste", (e) => {
  if (!S.editing || !e.target.closest?.(".msg-edit-ta")) return;
  const imgs = filesFromTransfer(e.clipboardData).filter((f) => /^image\//.test(f.type || ""));
  if (!imgs.length) return;
  e.preventDefault();
  attachFilesTo(S.editing.attachments, imgs, renderEditAttachments, { pasted: true, imagesOnly: true });
});
$("#chatList").addEventListener("dragover", (e) => {
  if (!S.editing || !e.target.closest?.(".msg-edit-form")) return;
  if ([...(e.dataTransfer?.types || [])].includes("Files")) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }
});
$("#chatList").addEventListener("drop", (e) => {
  if (!S.editing || !e.target.closest?.(".msg-edit-form")) return;
  if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
  e.preventDefault();
  e.stopPropagation();
  const imgs = filesFromTransfer(e.dataTransfer).filter((f) => /^image\//.test(f.type || ""));
  if (imgs.length) attachFilesTo(S.editing.attachments, imgs, renderEditAttachments, { imagesOnly: true });
});
$("#chatList").addEventListener("click", (e) => {
  if (!S.editing) return;
  if (e.target.closest("[data-edit-pick]")) {
    $(`#chatList [data-edit-form="${S.editing.index}"] [data-edit-file]`)?.click();
    return;
  }
  const v = e.target.closest(".edit-att button[data-view]");
  if (v) {
    const a = S.editing.attachments[Number(v.dataset.view)];
    if (a?.dataUrl) openLightbox(a.dataUrl, v);
    return;
  }
  const rm = e.target.closest(".edit-att button[data-i]");
  if (rm) {
    S.editing.attachments.splice(Number(rm.dataset.i), 1);
    renderEditAttachments();
  }
});
$("#chatList").addEventListener("change", async (e) => {
  if (!S.editing || !e.target.matches?.("[data-edit-file]")) return;
  await attachFilesTo(S.editing.attachments, e.target.files, renderEditAttachments, { imagesOnly: true });
  e.target.value = "";
});
$("#chatList").addEventListener("input", (e) => {
  const ta = e.target.closest(".msg-edit-ta");
  if (!ta || !S.editing) return;
  S.editing.text = ta.value;
  S.editing.sel = [ta.selectionStart, ta.selectionEnd];
  ta.style.height = "auto";
  ta.style.height = `${Math.min(320, ta.scrollHeight + 2)}px`;
});
$("#chatList").addEventListener("focusin", (e) => {
  if (S.editing && e.target.closest?.(".msg-edit-ta")) S.editing.focus = true;
});
$("#chatList").addEventListener("focusout", (e) => {
  const ta = e.target.closest?.(".msg-edit-ta");
  if (S.editing && ta) {
    S.editing.sel = [ta.selectionStart, ta.selectionEnd];
    S.editing.focus = false;
  }
});
$("#chatList").addEventListener("keydown", (e) => {
  const choiceBtn = e.target.closest?.(".choice-card button");
  if (choiceBtn && e.key === " " && !e.repeat) {
    e.preventDefault();
    e.stopPropagation();
    choiceBtn.click();
    return;
  }
  if (!e.target.closest?.(".msg-edit-ta")) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); S.editing = null; renderChat(); }
  else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submitEdit();
  }
});

// ==== Question cards — one question at a time above the chat box ====
// ---- Docked Queen Bee question panel (one question at a time above the chat box)
function choiceDraftKey(threadId, msgId) { return `${threadId}:${msgId}`; }
function choiceQuestionHasAnswer(ans) {
  if (!ans || typeof ans !== "object") return false;
  return (Array.isArray(ans.selected) && ans.selected.length > 0) || Boolean(String(ans.other || "").trim());
}
function activeChoiceForThread(threadId) {
  if (!threadId) return null;
  const thr = S.st?.threads?.find((x) => x.id === threadId);
  const reopen = S.reopenChoice?.threadId === threadId ? S.reopenChoice : null;
  if (isChoiceReadOnly(thr)) {
    if (reopen) S.reopenChoice = null;
    return null;
  }
  const msgs = S.st?.messages?.[threadId] || [];
  const pending = pendingChoiceCards(msgs);
  if (reopen) {
    // v2.10.3 (WRK-27): a new question never takes over the box in which the user is changing an answer
    if (choiceAnswerChangeable(msgs, reopen.messageId)) return { msg: msgs.find((x) => x?.id === reopen.messageId), isReopen: true, queued: pending.length };
    S.reopenChoice = null;
  }
  return pending.length ? { msg: pending[0], isReopen: false, queued: pending.length - 1 } : null;
}
/** The active card, but only when this dock really shows it. Redraws can wait (whenIdle), and input meant for the old card must never land in the next one. */
function shownChoice(dockEl, threadId) {
  const active = activeChoiceForThread(threadId);
  if (active && dockEl.querySelector("[data-choice-card]")?.dataset.choiceCard === active.msg.id) return active;
  renderChoiceDockFor(dockEl, threadId);
  return null;
}
/**
 * v2.10.3 (WRK-27): settled cards by message id, until a state snapshot has them too. A snapshot or event from before the click
 * must not bring a card back, nor the first answer after it was changed. The higher choiceRevision() is always the newer one.
 */
const settledChoices = new Map();
function rememberChoice(threadId, msgId, questions) { settledChoices.set(msgId, { threadId, questions, at: ++busySeq }); }
/** `since` = number of the snapshot's request. One sent after the click confirms it; a thread list still on its way may be older. */
function keepSettledChoices(messages, since = 0) {
  for (const [id, { threadId, questions, at }] of settledChoices) {
    const m = messages?.[threadId]?.find?.((x) => x?.id === id);
    if (m?.meta?.questions && choiceRevision(m.meta.questions) < choiceRevision(questions)) m.meta = { ...m.meta, questions };
    else if (since > at && !S.threadLoads?.has(threadId)) settledChoices.delete(id);
  }
}
/** Is this card state older than what the user already sees or has just sent? */
function isOldChoice(threadId, msgId, questions) {
  const shown = (S.st?.messages?.[threadId] || []).find((x) => x?.id === msgId)?.meta?.questions;
  return choiceRevision(questions) < Math.max(choiceRevision(shown), choiceRevision(settledChoices.get(msgId)?.questions));
}
/** The server took the click (first answer, changed answer, dismissal): show that at once, without waiting for its message_meta event. */
function settleChoice(threadId, msgId, patch) {
  const m = (S.st?.messages?.[threadId] || []).find((x) => x?.id === msgId);
  const cur = m?.meta?.questions;
  if (!cur || choiceRevision({ ...cur, ...patch }) <= choiceRevision(cur)) return; // its event was faster
  m.meta = { ...m.meta, questions: { ...cur, ...patch } };
  rememberChoice(threadId, msgId, m.meta.questions);
}
function getChoiceDraft(threadId, msg, isReopen) {
  const key = choiceDraftKey(threadId, msg.id);
  const items = msg.meta?.questions?.items || [];
  let draft = S.choiceDrafts.get(key);
  if (!draft || draft.isReopen !== isReopen || draft.answers.length !== items.length) {
    const prev = isReopen && Array.isArray(msg.meta?.questions?.answers) ? msg.meta.questions.answers : [];
    const answers = items.map((_, i) => {
      const a = prev[i] && typeof prev[i] === "object" ? prev[i] : {};
      return {
        selected: Array.isArray(a.selected) ? [...a.selected] : [],
        other: typeof a.other === "string" ? a.other : "",
      };
    });
    draft = { messageId: msg.id, threadId, step: 0, collapsed: false, answers, submitting: false, isReopen };
    S.choiceDrafts.set(key, draft);
  }
  draft.step = Math.max(0, Math.min(Math.max(0, items.length - 1), draft.step));
  return draft;
}
function choiceDockSig(msg, draft, isReopen) {
  return `${msg.id}|${msg.meta?.questions?.status}|${isReopen ? 1 : 0}|${draft.step}|${draft.collapsed ? 1 : 0}|${draft.submitting ? 1 : 0}|${JSON.stringify(draft.answers)}`;
}
function syncChoiceQueueBadgeInPlace(dockEl, queued) {
  const badge = dockEl?.querySelector("[data-choice-queue-badge]");
  if (!badge) return;
  const count = Math.max(0, Number(queued) || 0);
  badge.hidden = count <= 0;
  badge.textContent = count > 0 ? `+${count} queued` : "";
}
function renderChoiceDockFor(dockEl, threadId, { force = false } = {}) {
  if (!dockEl) return;
  const active = activeChoiceForThread(threadId);
  if (!active) {
    if (!dockEl.hidden || dockEl._choiceSig) {
      dockEl.hidden = true;
      dockEl.innerHTML = "";
      dockEl._choiceSig = "";
    }
    return;
  }
  const { msg, isReopen, queued = 0 } = active;
  const draft = getChoiceDraft(threadId, msg, isReopen);
  const sig = choiceDockSig(msg, draft, isReopen);
  dockEl.hidden = false;
  const focused = dockEl.contains(document.activeElement) ? document.activeElement : null;
  // Keep active DOM intact (and never steal focus from it) when the active card itself hasn't changed;
  // newly queued questions only update the badge in place.
  if (dockEl._choiceSig === sig && dockEl.firstElementChild && (!force || focused)) {
    syncChoiceQueueBadgeInPlace(dockEl, queued);
    return;
  }
  // The cursor only returns to the same card: text typed for one question must not slide into the next one.
  const sameCard = dockEl.querySelector("[data-choice-card]")?.dataset.choiceCard === msg.id;
  const focusedOther = sameCard && focused?.classList.contains("choice-other") ? focused : null;
  const otherState = focusedOther
    ? { step: focusedOther.dataset.choiceOther, start: focusedOther.selectionStart, end: focusedOther.selectionEnd }
    : null;
  dockEl._choiceSig = sig;
  dockEl.innerHTML = choicePanelHtml(msg, {
    step: draft.step,
    collapsed: draft.collapsed,
    answers: draft.answers,
    reopened: isReopen,
    submitting: draft.submitting,
    queued,
  });
  if (otherState && String(draft.step) === String(otherState.step)) {
    const nextInp = dockEl.querySelector(`.choice-other[data-choice-other="${draft.step}"]`);
    if (nextInp) {
      nextInp.focus({ preventScroll: true });
      try { if (otherState.start != null) nextInp.setSelectionRange(otherState.start, otherState.end ?? otherState.start); } catch { /* ignore */ }
    }
  }
}
function renderChoiceDock(force = false) {
  renderChoiceDockFor($("#choiceDock"), S.threadId, { force });
  for (const [paneId, cp] of chatPanes) {
    renderChoiceDockFor(cp.el.querySelector(".cp-choice-dock"), threadOfPane(paneId), { force });
  }
}
function syncOtherChoiceDocks(sourceDock, threadId) {
  const mainDock = $("#choiceDock");
  if (mainDock && mainDock !== sourceDock && S.threadId === threadId) renderChoiceDockFor(mainDock, threadId);
  for (const [paneId, cp] of chatPanes) {
    const d = cp.el.querySelector(".cp-choice-dock");
    if (d && d !== sourceDock && threadOfPane(paneId) === threadId) renderChoiceDockFor(d, threadId);
  }
}
function focusChoicePanel(dockEl, prefer = "panel") {
  if (!dockEl || dockEl.hidden) return;
  if (prefer === "expand") {
    dockEl.querySelector("[data-choice-expand]")?.focus({ preventScroll: true });
    return;
  }
  if (prefer === "opt") {
    const other = dockEl.querySelector(".choice-other");
    ((other?.value.trim() ? other : null) || dockEl.querySelector(".choice-opt.selected") || dockEl.querySelector(".choice-opt") || other || dockEl.querySelector(".choice-panel"))?.focus({ preventScroll: true });
    return;
  }
  (dockEl.querySelector(".choice-panel") || dockEl.querySelector(".choice-opt"))?.focus({ preventScroll: true });
}
/** After a card was sent or dismissed: the keyboard goes on in the dock, unless the user has moved on to something else. */
function refocusChoiceDock(dockEl, prefer = "panel") {
  if (!document.activeElement || document.activeElement === document.body) focusChoicePanel(dockEl, prefer);
}
/** Where a waiting question stands, counted like the "+N queued" badge, and what has to happen first. */
function queuedChoiceText(threadId, msgId, isReopen) {
  const at = pendingChoiceCards(S.st?.messages?.[threadId] || []).findIndex((x) => x.id === msgId) + (isReopen ? 1 : 0);
  const place = at > 1 ? `That question is #${at} in queue` : "That question is next in line";
  return `${place} — ${isReopen ? "submit or cancel the changed answer first" : "answer or dismiss the current question first"}.`;
}
function expandChoiceDockFor(dockEl, threadId, msgId = null) {
  const active = activeChoiceForThread(threadId);
  if (!active || !dockEl) return;
  if (msgId && msgId !== active.msg.id) toast(queuedChoiceText(threadId, msgId, active.isReopen), { ms: 3200 });
  const draft = getChoiceDraft(threadId, active.msg, active.isReopen);
  if (draft.collapsed) {
    draft.collapsed = false;
    renderChoiceDockFor(dockEl, threadId, { force: true });
    syncOtherChoiceDocks(dockEl, threadId);
  }
  focusChoicePanel(dockEl, "opt");
}
function reopenChoiceCard(threadId, msgId, dockEl = $("#choiceDock")) {
  if (S.reopenChoice?.threadId === threadId && S.reopenChoice.messageId === msgId) { // already open: a second click keeps what was typed there, and unfolds the box
    expandChoiceDockFor(dockEl, threadId);
    return;
  }
  S.reopenChoice = { threadId, messageId: msgId };
  S.choiceDrafts.delete(choiceDraftKey(threadId, msgId));
  renderChoiceDock(true);
  focusChoicePanel(dockEl, "opt");
}
function cancelReopenChoice({ restoreFocus = false, threadId = S.threadId } = {}) {
  const cur = S.reopenChoice;
  if (!cur || (threadId && cur.threadId !== threadId)) return false;
  S.reopenChoice = null;
  S.choiceDrafts.delete(choiceDraftKey(cur.threadId, cur.messageId));
  renderChoiceDock(true);
  if (restoreFocus) {
    const pane = cur.threadId === S.threadId ? null : [...chatPanes].find(([paneId]) => threadOfPane(paneId) === cur.threadId)?.[1].el;
    const change = (pane || $("#chatList")).querySelector(`[data-choice-change="${CSS.escape(cur.messageId)}"]`);
    if (change) change.focus({ preventScroll: true });
    else focusChoicePanel(pane ? pane.querySelector(".cp-choice-dock") : $("#choiceDock")); // a newer question waits there
  }
  return true;
}
function syncChoicePrimaryInPlace(dockEl, msg, draft, isReopen) {
  const curAns = draft.answers[draft.step] || { selected: [], other: "" };
  const canProceed = choiceQuestionHasAnswer(curAns);
  const primary = dockEl.querySelector("[data-choice-primary]");
  if (primary) {
    primary.disabled = !canProceed || draft.submitting;
    primary.classList.toggle("is-dimmed", !canProceed);
  }
  const otherRow = dockEl.querySelector(".choice-other-row");
  if (otherRow) otherRow.classList.toggle("has-val", Boolean(String(curAns.other || "").trim()));
  dockEl._choiceSig = choiceDockSig(msg, draft, isReopen);
}
function toggleChoiceOption(dockEl, threadId, idx) {
  const active = activeChoiceForThread(threadId);
  if (!active) return;
  const { msg, isReopen } = active;
  const draft = getChoiceDraft(threadId, msg, isReopen);
  if (draft.submitting) return;
  const item = msg.meta?.questions?.items?.[draft.step];
  const opt = item?.options?.[idx];
  if (opt === undefined) return;
  const ans = draft.answers[draft.step] || (draft.answers[draft.step] = { selected: [], other: "" });
  if (item.multiSelect) {
    const pos = ans.selected.indexOf(opt);
    if (pos >= 0) ans.selected.splice(pos, 1);
    else ans.selected.push(opt);
  } else {
    ans.selected = ans.selected[0] === opt ? [] : [opt];
  }
  const selSet = new Set(ans.selected);
  for (const b of dockEl.querySelectorAll(".choice-opt")) {
    const on = selSet.has(b.dataset.choiceOpt);
    b.classList.toggle("selected", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
    const chk = b.querySelector(".choice-check");
    if (chk) chk.textContent = on ? "✓" : "";
  }
  syncChoicePrimaryInPlace(dockEl, msg, draft, isReopen);
  syncOtherChoiceDocks(dockEl, threadId);
}
function submitChoiceCard(dockEl, threadId, msgId) {
  const active = activeChoiceForThread(threadId);
  if (!active || active.msg.id !== msgId) return;
  const { msg, isReopen } = active;
  const draft = getChoiceDraft(threadId, msg, isReopen);
  if (draft.submitting) return;
  const answers = draft.answers.map((a) => {
    const selected = Array.isArray(a?.selected) ? a.selected.filter(Boolean) : [];
    const other = String(a?.other || "").trim();
    return { selected, ...(other ? { other } : {}) };
  });
  if (!answers.some(choiceQuestionHasAnswer)) {
    toast("Pick an option or type an answer first", { error: true });
    return;
  }
  const hadFocus = dockEl.contains(document.activeElement);
  // Locked until the server answers. The main chat and a split pane share this draft, so neither can send it twice.
  draft.submitting = true;
  renderChoiceDock(true);
  api("/api/questions/respond", { threadId, messageId: msgId, answers, ...(isReopen ? { change: true } : {}) })
    .then((r) => {
      S.choiceDrafts.delete(choiceDraftKey(threadId, msgId));
      if (isReopen && S.reopenChoice?.messageId === msgId) S.reopenChoice = null;
      settleChoice(threadId, msgId, { status: "answered", answers, summary: r?.replyText, resolvedAt: r?.resolvedAt });
      renderChoiceDock(true);
      if (hadFocus) refocusChoiceDock(dockEl);
      refreshSoon();
      loadQueue(threadId);
      if (threadId === S.threadId) scrollChat(true);
    })
    .catch((err) => {
      draft.submitting = false;
      toast(err.message, { error: true });
      renderChoiceDock(true);
      if (hadFocus) refocusChoiceDock(dockEl, "opt");
      refreshSoon();
    });
}
function dismissChoiceCard(dockEl, threadId, msgId) {
  const active = activeChoiceForThread(threadId);
  if (!active || active.msg.id !== msgId || active.isReopen) return;
  const draft = getChoiceDraft(threadId, active.msg, false);
  if (draft.submitting) return;
  const hadFocus = dockEl.contains(document.activeElement);
  draft.submitting = true;
  renderChoiceDock(true);
  api("/api/questions/respond", { threadId, messageId: msgId, dismiss: true })
    .then((r) => {
      S.choiceDrafts.delete(choiceDraftKey(threadId, msgId));
      settleChoice(threadId, msgId, { status: "dismissed", resolvedAt: r?.resolvedAt });
      renderChoiceDock(true);
      if (hadFocus) refocusChoiceDock(dockEl);
      refreshSoon();
      loadQueue(threadId);
    })
    .catch((err) => {
      draft.submitting = false;
      toast(err.message, { error: true });
      renderChoiceDock(true);
      if (hadFocus) refocusChoiceDock(dockEl, "opt");
      refreshSoon();
    });
}
function advanceOrSubmitChoice(dockEl, threadId) {
  const active = activeChoiceForThread(threadId);
  if (!active) return;
  const { msg, isReopen } = active;
  const draft = getChoiceDraft(threadId, msg, isReopen);
  if (draft.submitting || draft.collapsed) return;
  const total = msg.meta?.questions?.items?.length || 0;
  if (!choiceQuestionHasAnswer(draft.answers[draft.step])) return;
  if (draft.step < total - 1) {
    draft.step += 1;
    renderChoiceDockFor(dockEl, threadId, { force: true });
    syncOtherChoiceDocks(dockEl, threadId);
    focusChoicePanel(dockEl, "panel");
  } else {
    submitChoiceCard(dockEl, threadId, msg.id);
  }
}
function bindChoiceDock(dockEl, getThreadId) {
  if (!dockEl) return;
  dockEl.addEventListener("input", (e) => {
    const inp = e.target.closest?.(".choice-other");
    if (!inp) return;
    const tid = getThreadId();
    const active = shownChoice(dockEl, tid);
    if (!active) return;
    const draft = getChoiceDraft(tid, active.msg, active.isReopen);
    const qi = Number(inp.dataset.choiceOther);
    if (!Number.isInteger(qi) || !draft.answers[qi]) return;
    draft.answers[qi].other = inp.value;
    const item = active.msg.meta?.questions?.items?.[qi];
    if (item && !item.multiSelect && inp.value.trim() && draft.answers[qi].selected.length) {
      draft.answers[qi].selected = [];
      for (const b of dockEl.querySelectorAll(".choice-opt.selected")) {
        b.classList.remove("selected");
        b.setAttribute("aria-pressed", "false");
      }
    }
    syncChoicePrimaryInPlace(dockEl, active.msg, draft, active.isReopen);
    syncOtherChoiceDocks(dockEl, tid);
  });
  dockEl.addEventListener("click", (e) => {
    const tid = getThreadId();
    const active = shownChoice(dockEl, tid);
    if (!active) return;
    const { msg, isReopen } = active;
    const draft = getChoiceDraft(tid, msg, isReopen);
    const total = msg.meta?.questions?.items?.length || 0;
    if (e.target.closest("[data-choice-cancel]")) {
      cancelReopenChoice({ restoreFocus: true, threadId: tid });
      return;
    }
    if (e.target.closest("[data-choice-dismiss]")) {
      dismissChoiceCard(dockEl, tid, msg.id);
      return;
    }
    if (e.target.closest("[data-choice-expand]")) {
      draft.collapsed = false;
      renderChoiceDockFor(dockEl, tid, { force: true });
      syncOtherChoiceDocks(dockEl, tid);
      focusChoicePanel(dockEl, "opt");
      return;
    }
    if (e.target.closest("[data-choice-collapse]")) {
      draft.collapsed = true;
      renderChoiceDockFor(dockEl, tid, { force: true });
      syncOtherChoiceDocks(dockEl, tid);
      focusChoicePanel(dockEl, "expand");
      return;
    }
    if (e.target.closest("[data-choice-prev]")) {
      if (draft.step > 0) {
        draft.step -= 1;
        renderChoiceDockFor(dockEl, tid, { force: true });
        syncOtherChoiceDocks(dockEl, tid);
        focusChoicePanel(dockEl, "panel");
      }
      return;
    }
    if (e.target.closest("[data-choice-next]")) {
      if (draft.step < total - 1) {
        draft.step += 1;
        renderChoiceDockFor(dockEl, tid, { force: true });
        syncOtherChoiceDocks(dockEl, tid);
        focusChoicePanel(dockEl, "panel");
      }
      return;
    }
    const optBtn = e.target.closest("[data-choice-opt]");
    if (optBtn) {
      const idx = Number(optBtn.dataset.choiceIndex);
      if (Number.isInteger(idx)) toggleChoiceOption(dockEl, tid, idx);
      return;
    }
    if (e.target.closest("[data-choice-skip]")) {
      if (draft.submitting) return;
      draft.answers[draft.step] = { selected: [], other: "" };
      if (draft.step < total - 1) {
        draft.step += 1;
        renderChoiceDockFor(dockEl, tid, { force: true });
        syncOtherChoiceDocks(dockEl, tid);
        focusChoicePanel(dockEl, "panel");
      } else if (draft.answers.some(choiceQuestionHasAnswer)) {
        submitChoiceCard(dockEl, tid, msg.id);
      } else if (isReopen) {
        cancelReopenChoice({ restoreFocus: true, threadId: tid });
      } else {
        dismissChoiceCard(dockEl, tid, msg.id);
      }
      return;
    }
    if (e.target.closest("[data-choice-continue]")) {
      advanceOrSubmitChoice(dockEl, tid);
      return;
    }
    if (e.target.closest("[data-choice-submit]")) {
      submitChoiceCard(dockEl, tid, msg.id);
      return;
    }
  });
  dockEl.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const tid = getThreadId();
    const active = shownChoice(dockEl, tid);
    if (!active) return;
    const { msg, isReopen } = active;
    const draft = getChoiceDraft(tid, msg, isReopen);
    const total = msg.meta?.questions?.items?.length || 0;
    const inOther = Boolean(e.target.closest?.(".choice-other"));
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (isReopen) cancelReopenChoice({ restoreFocus: true, threadId: tid });
      else if (!draft.collapsed) {
        draft.collapsed = true;
        renderChoiceDockFor(dockEl, tid, { force: true });
        syncOtherChoiceDocks(dockEl, tid);
        focusChoicePanel(dockEl, "expand");
      }
      return;
    }
    if (draft.collapsed || draft.submitting) return;
    if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (inOther || e.target.closest?.(".choice-opt") || e.target.matches?.(".choice-panel")) {
        e.preventDefault();
        e.stopPropagation();
        advanceOrSubmitChoice(dockEl, tid);
      }
      return;
    }
    if (inOther || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key >= "1" && e.key <= "9") {
      const idx = Number(e.key) - 1;
      const opts = msg.meta?.questions?.items?.[draft.step]?.options || [];
      if (idx < opts.length) {
        e.preventDefault();
        toggleChoiceOption(dockEl, tid, idx);
        dockEl.querySelector(`.choice-opt[data-choice-index="${idx}"]`)?.focus({ preventScroll: true });
      } else if (idx === opts.length) {
        e.preventDefault();
        dockEl.querySelector(".choice-other")?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === "ArrowLeft" && total > 1) {
      e.preventDefault();
      if (draft.step > 0) {
        draft.step -= 1;
        renderChoiceDockFor(dockEl, tid, { force: true });
        syncOtherChoiceDocks(dockEl, tid);
        focusChoicePanel(dockEl, "panel");
      }
      return;
    }
    if (e.key === "ArrowRight" && total > 1) {
      e.preventDefault();
      if (draft.step < total - 1) {
        draft.step += 1;
        renderChoiceDockFor(dockEl, tid, { force: true });
        syncOtherChoiceDocks(dockEl, tid);
        focusChoicePanel(dockEl, "panel");
      }
      return;
    }
  });
}
bindChoiceDock($("#choiceDock"), () => S.threadId);
// ==== Clicks in the chat — handled on the list itself, because its messages are redrawn all the time ====
$("#chatList").addEventListener("submit", (e) => {
  if (e.target.closest("[data-edit-form]")) {
    e.preventDefault();
    submitEdit();
  }
});
attachRichChat($("#chatList"), { onToggle: () => chatBackdrop.sync() }); // v2.0.0 Int 4A: rich chat folds + preview cards
$("#chatList").addEventListener("change", (e) => {
  if (e.target.closest(".pv-card")) pivotCard.onChange(e);
  else if (e.target.closest(".hs-card")) studioCards.onChange(e);
});
$("#chatList").addEventListener("click", (e) => {
  if (e.target.closest(".pv-card")) {
    pivotCard.onClick(e);
    return;
  } // v2.9.0
  if (e.target.closest(".hs-card")) {
    studioCards.onClick(e);
    return;
  } // v2.6.0
  // v1.2.5 Wave 3 checkpoint pills
  const cpd = e.target.closest("[data-cp-diff]");
  if (cpd) {
    diffSource = { kind: "checkpoint", threadId: S.threadId, cid: cpd.dataset.cpDiff };
    diffFile = null;
    setTab("diffs");
    loadDiffs();
    return;
  }
  const cpu = e.target.closest("[data-cp-undo]");
  if (cpu) {
    S.cpConfirm = cpu.dataset.cpUndo;
    renderChat();
    return;
  }
  if (e.target.closest("[data-cp-undo-no]")) {
    S.cpConfirm = null;
    renderChat();
    return;
  }
  const cpy = e.target.closest("[data-cp-undo-yes]");
  if (cpy) {
    cpy.disabled = true;
    revertCheckpoint(cpy.dataset.cpUndoYes);
    return;
  }
  const editBtn = e.target.closest("[data-edit-msg]");
  if (editBtn) {
    startEdit(Number(editBtn.dataset.editMsg));
    return;
  }
  const regenBtn = e.target.closest("[data-regenmsg]");
  if (regenBtn) {
    regenerateReply(Number(regenBtn.dataset.regenmsg));
    return;
  }
  const retryUm = e.target.closest("[data-retry-unsupported]"); // v2.5.0: user-clicked "Retry with <model>"
  if (retryUm) { retryUm.disabled = true; retryUnsupportedModel(Number(retryUm.dataset.retryUnsupported)); return; }
  if (e.target.closest("[data-edit-cancel]")) {
    S.editing = null;
    renderChat();
    return;
  }
  const abBtn = e.target.closest("[data-ab-decision]"); // v2.3 (BRW-04) agent browser approval card
  if (abBtn) {
    const card = abBtn.closest(".ab-card");
    for (const b of card?.querySelectorAll("button") || []) b.disabled = true;
    // v2.4.4: allow_once | allow_site | allow_always | deny (password / purchase cards only offer allow_once / deny)
    const approvalId = abBtn.dataset.abId;
    const decision = abBtn.dataset.abDecision;
    api("/api/agent-browser/approval", { approvalId, decision })
      .then(() => {
        S.browserApprovals.delete(approvalId);
        toast(AB_DECISION_TOAST[decision] || "Allowed in your Browser", { ms: 1600 });
        renderChat();
      })
      .catch((err) => {
        toast(err.message, { error: true });
        if (err?.status === 404) {
          S.browserApprovals.delete(approvalId);
          renderChat();
        } else for (const b of card?.querySelectorAll("button") || []) b.disabled = false;
      });
    return;
  }
  if (appActionCards.onClick(e)) return; // v2.10.0
  const permBtn = e.target.closest("[data-perm-decision]"); // v1.2.15 inline permission card
  if (permBtn) {
    const card = permBtn.closest(".perm-card");
    for (const b of card?.querySelectorAll("button") || []) b.disabled = true;
    api("/api/permissions/respond", { threadId: S.threadId, messageId: permBtn.dataset.permMsg, decision: permBtn.dataset.permDecision })
      .then((r) => { if (r?.status === "allowed") toast(r.retried === "queued" ? "Allowed - your request will retry as soon as this turn finishes" : r.retried ? "Allowed - retrying your request" : "Allowed", { ms: 2200 }); refreshSoon(); })
      .catch((err) => {
        toast(err.message, { error: true });
        for (const b of card?.querySelectorAll("button") || []) b.disabled = false;
        refreshSoon();
      });
    return;
  }
  const choiceChange = e.target.closest("[data-choice-change]");
  if (choiceChange) {
    const msgId = choiceChange.dataset.choiceChange;
    if (msgId && !isChoiceReadOnly(currentThread())) reopenChoiceCard(S.threadId, msgId, $("#choiceDock"));
    return;
  }
  const choiceStatus = e.target.closest("[data-choice-status]");
  if (choiceStatus) {
    expandChoiceDockFor($("#choiceDock"), S.threadId, choiceStatus.dataset.choiceStatus);
    return;
  }
  const decision = e.target.closest("[data-decision]");
  if (decision) {
    decision.disabled = true;
    api(`/api/threads/${S.threadId}/approval`, { id: decision.dataset.plan, decision: decision.dataset.decision })
      .then(refreshState).catch(err => {
        toast(err.message, { error: true });
        refreshSoon();
      });
    return;
  }
  if (copyReplyFromClick(e.target, S.st?.messages?.[S.threadId], copyText, msgText)) return; // v1.2.5 footer Copy reply
  const readBtn = e.target.closest("[data-readmsg]");
  if (readBtn) {
    const mi = Number(readBtn.dataset.readmsg);
    const m = (S.st?.messages?.[S.threadId] || [])[mi];
    if (m) S.voice?.readAloud(readMsgKey(S.threadId, mi, m), msgText(m));
    return;
  }
  const copyBtn = e.target.closest("[data-copy-code]");
  if (copyBtn) {
    copyText(copyBtn.closest(".code-block")?.querySelector("pre")?.textContent || "", "code");
    return;
  }
  const vizOpen = e.target.closest("[data-viz-open]"); // v1.2.7 visualization header: Open in browser / Explorer
  if (vizOpen) { const p = vizOpen.closest("figure.viz")?.dataset.vizPath; if (p) (vizOpen.dataset.vizOpen === "explorer" ? openExplorer(p) : openDefault(p)); return; }
  const fcToggle = e.target.closest("[data-fc-toggle]"); // v1.2.7 file-changes card: View changes = every file
  if (fcToggle) {
    fcToggle.closest(".fc-card")?.classList.toggle("fc-open");
    return;
  }
  // v1.2.15: chat images and image attachment tiles / chips open full-window (Preview in side panel: right-click menu)
  if (openImageFrom(e.target)) { e.preventDefault(); return; }
  const link = e.target.closest("[data-link-kind]");
  if (link) { e.preventDefault(); openLink(link.dataset.linkKind, link.dataset.href, link); return; }
  const h = e.target.closest(".wcard-h");
  if (h) { const c = h.parentElement; c.classList.toggle("collapsed"); const k = c.dataset.card; c.classList.contains("collapsed") ? expandedWorkerCards.delete(k) : expandedWorkerCards.add(k); }
});
// ==== Pictures, links and the side panel — what a click on them opens (SET-07) ====
// ---- v1.2.15 full-window image lightbox (#lightbox): any chat image, attachment tile or composer thumbnail opens it,
// fitted to the window. Escape, Enter or Space closes it and focus returns to the image that opened it.
// v1.2.18: every image LINK in chat ([shot.png](file:///...), local .png / .jpg / .gif / .webp / .bmp / .svg paths)
// opens here too (never the Side Preview). It closes on the semi-translucent × button, Escape, or a click on the
// dimmed backdrop; a click on the image itself keeps it open. Right-click menus on chat images are unchanged.
let lightboxReturn = null;
let lightboxTarget = null; // v1.2.18 Wave 3: what the viewer shows (the "Annotate" button opens it in the Side Panel)
/** The chat image / image attachment tile / image chip under el, opened full-window. true when one was opened. */
function openImageFrom(el) {
  const tile = el?.closest?.(".att-tile-link[data-href], .att-chip.lnk-image[data-href]");
  if (tile) { openLightbox(tile.dataset.href, tile); return true; }
  const img = el?.closest?.("img.att-img, img.att-tile");
  if (img) {
    openLightbox(img.dataset.src || img.closest("[data-href]")?.dataset.href || img.getAttribute("src"), img);
    return true;
  }
  return false;
}
function lightboxSrc(t) {
  const v = String(t || "");
  return /^(?:data:image\/|blob:)/i.test(v) ? v : previewUrl(v);
}
function openLightbox(target, from = null) {
  if (!target) return;
  const lb = $("#lightbox");
  const img = $("#lightboxImg");
  lightboxReturn = from || document.activeElement;
  lightboxTarget = target;
  img.style.width = "";
  img.style.height = "";
  img.src = lightboxSrc(target);
  img.alt = from?.getAttribute?.("alt") || from?.querySelector?.("img")?.getAttribute("alt") || (String(target).startsWith("data:") ? "Attached image" : baseName(target)) || "Image";
  lb.hidden = false;
  lb.focus({ preventScroll: true });
}
function closeLightbox() {
  const lb = $("#lightbox");
  if (lb.hidden) return;
  lb.hidden = true;
  $("#lightboxImg").removeAttribute("src");
  $("#lightboxImg").style.width = "";
  $("#lightboxImg").style.height = "";
  const back = lightboxReturn;
  lightboxReturn = null;
  lightboxTarget = null;
  if (back?.isConnected) back.focus?.({ preventScroll: true });
}
/** v1.2.18: scale the image (up or down) to fill 96 % x 94 % of the window, aspect kept; the box is the visible image. */
function fitLightbox() {
  const img = $("#lightboxImg");
  if ($("#lightbox").hidden || !img.naturalWidth || !img.naturalHeight) return;
  const k = Math.min((window.innerWidth * 0.96) / img.naturalWidth, (window.innerHeight * 0.94) / img.naturalHeight);
  img.style.width = `${Math.floor(img.naturalWidth * k)}px`;
  img.style.height = `${Math.floor(img.naturalHeight * k)}px`;
}
$("#lightboxImg").addEventListener("load", fitLightbox);
// v2.8.4 (SET-07): a missing or blocked picture (404 / 403) closes the viewer with a message instead of leaving an empty window
$("#lightboxImg").addEventListener("error", () => {
  if ($("#lightbox").hidden || !$("#lightboxImg").getAttribute("src")) return; // closing removes the src: not an error
  const t = String(lightboxTarget || "");
  closeLightbox();
  toast(`Could not open ${/^(?:data:|blob:)/i.test(t) || !t ? "this image" : baseName(t) || "this image"}: the file is missing or Hivemind may not read it`, { error: true });
});
window.addEventListener("resize", fitLightbox);
$("#lightbox").onclick = (e) => { if (e.target !== $("#lightboxImg")) closeLightbox(); }; // backdrop or × closes
$("#lightbox").addEventListener("keydown", (e) => {
  if (["Escape", "Enter", " "].includes(e.key)) { e.preventDefault(); e.stopPropagation(); closeLightbox(); }
  else if (e.key === "Tab") { // focus stays inside the dialog: viewer -> Annotate -> × (Shift+Tab reverses)
    e.preventDefault();
    const ring = [$("#lightbox"), $("#lightboxAnnotate"), $("#lightboxClose")];
    const i = Math.max(0, ring.indexOf(document.activeElement));
    ring[(i + (e.shiftKey ? ring.length - 1 : 1)) % ring.length].focus();
  }
});
// v1.2.18 Wave 3: the subtle "Annotate" button next to × closes the viewer and opens the image in the Side Panel with
// the sketch / comment tools active (Enter / Space on it does the same; it never falls through to the backdrop close).
$("#lightboxAnnotate").addEventListener("click", (e) => { e.stopPropagation(); const t = lightboxTarget; closeLightbox(); if (t) annotateInSidePanel(t); });
$("#lightboxAnnotate").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    e.stopPropagation();
    $("#lightboxAnnotate").click();
  }
});

// ------------------------------------------------------------------ v1.2.2 smart links, side preview & context menus
// v2.3 Links: a left-click is classified into one of eight file types (web/link_click.js) and runs the action picked in
// Settings › Chat Links (defaults: web + PDF -> built-in Browser, image -> full-window viewer, code / Markdown / media -> Side Panel,
// folder / other -> File Explorer). Right-click menus keep offering every action.
// Every action goes through a token-protected endpoint (server/local_open.mjs rules: http(s) only, argv-only launches,
// executables / scripts never opened, UNC paths refused).
const linkProjectId = () => currentProjectId() || undefined; // v2.3 CTX-02: a fresh New Chat never inherits another project
const linkQuery = (p) => new URLSearchParams({ path: p, ...(linkProjectId() ? { projectId: linkProjectId() } : {}) });
const previewUrl = (t) => withToken(/^\/api\/(?:attachments\/|projects\/[^/?#]+\/production-gate\/evidence\/)/.test(String(t)) ? t : `/api/file/preview?${linkQuery(t)}`);
const failToast = (e) => toast(e.message, { error: true });
async function openExternal(url) { try { await api("/api/open/external", { url }); toast("Opened in your browser", { ms: 1200 }); } catch (e) { failToast(e); } }
async function openExplorer(p, projectId = linkProjectId()) { try { await api("/api/open/explorer", { path: p, projectId }); } catch (e) { failToast(e); } }
async function openDefault(p) { try { await api("/api/open/default", { path: p, projectId: linkProjectId() }); } catch (e) { failToast(e); } }
/** v2.3 Side Panel for a text-ish local file: code viewer, rendered Markdown, or a clean info card (binary / too big / outside). */
async function openFileInSidePanel(t, type) {
  setTab("chat");
  try {
    const r = await api(`/api/file/content?${linkQuery(t)}`);
    if (type === "markdown") sidePreview.showMarkdown({ path: r.path, relPath: t, name: r.name, html: renderMarkdown(r.text), size: r.size });
    else sidePreview.showCode({ path: r.path, relPath: t, name: r.name, text: r.text, size: r.size });
  } catch (e) {
    sidePreview.showInfo({ target: t, name: baseName(t), message: e.status === 415 || /binary/i.test(e.message || "") ? "Binary file - no text preview." : String(e.message || "No preview for this file.") });
  }
}
/** v2.3 the left-click on a chat link: classify, then run the user's Settings › Chat Links action for that type. */
function openLink(kind, target, from = null) {
  if (!target) return;
  const type = classifyLinkTarget(kind, target);
  const action = linkClickAction(S.st?.settings, type);
  const isWeb = /^https?:\/\//i.test(String(target));
  if (isWeb) { // web pages and web PDFs: never a local-file action
    if (action === "browser") openInBuiltinBrowser(target); else openExternal(target);
    return;
  }
  if (action === "explorer") { openExplorer(target); return; }
  if (action === "default") { openDefault(target); return; }
  if (action === "lightbox") { openLightbox(target, from); return; }
  if (action === "browser") { // a LOCAL PDF can never load from Hivemind's own server inside the Browser (native_browser.rs)
    toast("Local PDFs open in your default app (the built-in Browser only loads web pages)", { ms: 2400 });
    openDefault(target);
    return;
  }
  // action === "side_panel"
  if (type === "image") { setTab("chat"); sidePreview.showImage(target); return; }
  if (type === "media") { setTab("chat"); sidePreview.showMedia({ target, name: baseName(target), kind: mediaKind(target) || "video", url: withToken(`/api/file/media?${linkQuery(target)}`) }); return; }
  openFileInSidePanel(target, type);
}
async function copyText(text, what = "text") {
  const s = String(text ?? "");
  try { await navigator.clipboard.writeText(s); } catch {
    const ta = document.createElement("textarea"); ta.value = s; ta.style.cssText = "position:fixed;opacity:0;left:-9999px";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } finally { ta.remove(); }
  }
  toast(`Copied ${what}`, { ms: 1400 });
}
function attachContext(p) {
  const tag = `[context: ${p}]`;
  const v = composer.value.replace(/\s+$/, "");
  composer.value = v ? `${v} ${tag} ` : `${tag} `;
  setTab("chat");
  composer.dispatchEvent(new Event("input"));
  composer.focus();
  composer.setSelectionRange(composer.value.length, composer.value.length);
  toast("Attached as context", { ms: 1400 });
}
async function copyFileContents(p) {
  try { const r = await api(`/api/file/content?${linkQuery(p)}`); await copyText(r.text, `the contents of ${r.name}`); } catch (e) { failToast(e); }
}
async function saveImage(t) {
  try {
    const res = await fetch(previewUrl(t));
    if (!res.ok) {
      let msg = "";
      try { msg = (await res.json()).error; } catch { /* not JSON */ }
      throw new Error(msg || `HTTP ${res.status}`);
    }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement("a"); a.href = url; a.download = baseName(t) || "image.png";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(`Saving ${a.download}…`, { ms: 1600 });
  } catch (e) { toast(`Save failed: ${e.message}`, { error: true }); }
}

// ---- Side Preview Panel (#sidePreview) inside the Chat pane
const sidePreview = createSidePreview($("#sidePreview"), {
  host: $("#view-chat"), esc, imageUrl: lightboxSrc, nameOf: (t) => (/^(?:data|blob):/i.test(String(t)) ? "Attached image" : baseName(t)),
  onExplorer: (t) => openExplorer(t), onDefault: (t) => openDefault(t), onOpenThread: (id) => {
    if (isDeptPeek(id)) {
      setTab("board");
      studioTab.openDept(id.slice(5));
    } else goToThread(id);
  },
  onImageMenu: (t, e) => ctxMenu.open(imageMenu(t, menuCtx), e.clientX, e.clientY),
  onAnnotate: (t, state, img) => syncAnnotationAttachment(t, state, img),
  annotationFor: (t) => annotationEntry(t)?.annotationState || null,
  onAnnotateMode: (on) => (on ? enterAnnotateLayout() : exitAnnotateLayout()), // v1.2.18 focused Annotation Layout
  onUserResize: () => { if (annoLayout) annoLayout.spWidth = null; }, // a manual drawer drag while annotating sticks
  onCopyText: (t, lbl) => copyText(t, lbl),
  onAttachFile: (relPath) => {
    if (!relPath) return;
    setTab("chat");
    const pad = composer.selectionStart && !/\s$/.test(composer.value.slice(0, composer.selectionStart)) ? " " : "";
    composer.setRangeText(`${pad}@${relPath} `, composer.selectionStart, composer.selectionEnd, "end");
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    composer.focus();
  },
});

// ---- v1.3.0 Project File Explorer (Chats | Files toggle in sidebar + Code Viewer in #sidePreview)
async function openProjectFile(relPath) {
  const pid = S.st?.activeProjectId || "";
  if (!pid || !relPath) return;
  if (isImageFilePath(relPath)) {
    setTab("chat");
    sidePreview.showImage(relPath);
    return;
  }
  try {
    const r = await api(`/api/file/content?path=${encodeURIComponent(relPath)}&projectId=${encodeURIComponent(pid)}`);
    setTab("chat");
    sidePreview.showCode({ path: r.path, relPath, name: r.name, text: r.text, size: r.size });
  } catch (e) { toast(e.message || "Could not open file", { error: true }); }
}
fileExplorer = createFileExplorer($("#fileExplorer"), {
  api, esc, getProject: currentProject, onOpenFile: openProjectFile, toast: (t, o) => toast(t, o),
});
$("#sbModeSeg")?.addEventListener("click", (e) => {
  const b = e.target.closest("[data-sb-mode]");
  if (!b) return;
  const mode = b.dataset.sbMode === "files" ? "files" : "chats";
  $$("#sbModeSeg [data-sb-mode]").forEach((x) => {
    const on = x.dataset.sbMode === mode;
    x.classList.toggle("on", on);
    x.setAttribute("aria-selected", String(on));
  });
  $("#threadTop").hidden = mode !== "chats";
  $("#threadList").hidden = mode !== "chats";
  $("#fileExplorer").hidden = mode !== "files";
  if (mode === "files") fileExplorer.refresh();
});

// ---- v1.2.18: focused Annotation Layout. While an image is annotated in the Side Panel the left sidebar shrinks to its
// ultra-thin icon rail, the right dashboard to a slim strip, the Chat column takes the rest and the Side Panel grows to
// ~62 % of it. Live DOM sizes only (dock.setTemporaryRootSizes - never committed), so the saved layout on disk stays
// intact even if the app closes mid-annotation; Done / × puts the exact previous sizes and --sp-w back.
const ANNO_LEFT_PX = 56;
const ANNO_RIGHT_PX = 136;
const ANNO_SP_FRAC = 0.62;
let annoLayout = null; // { rootSizes, spWidth } snapshot taken ONCE when the focus layout starts
const isChatPanel = (p) => p === "chat" || isChatPane(p);
/** Pure-ish: temporary root widths [px | null] for `panels` (dock.rootPanels()) in a dock `width` px wide, or null. */
function annotateRootWidths(panels, width) {
  if (!Array.isArray(panels) || !panels.some((p) => p?.some(isChatPanel))) return null;
  const W = width > 0 ? width : 1440;
  const left = Math.max(52, ANNO_LEFT_PX);
  const right = Math.round(Math.min(W * 0.11, Math.max(W * 0.09, ANNO_RIGHT_PX)));
  return panels.map((p) => (!p || p.some(isChatPanel) ? null : p.includes("threads") ? left : right));
}
function enterAnnotateLayout() {
  if (POPOUT) return;
  if (!annoLayout) annoLayout = { rootSizes: dock.rootSizes(), spWidth: sidePreview.width };
  const widths = annotateRootWidths(dock.rootPanels(), $("#dock").getBoundingClientRect().width);
  if (widths) dock.setTemporaryRootSizes(widths);
  const chatW = $("#view-chat").getBoundingClientRect().width;
  if (chatW > 0) sidePreview.setTemporaryWidth(Math.round(chatW * ANNO_SP_FRAC));
  requestAnimationFrame(() => sidePreview.refit());
}
function exitAnnotateLayout() {
  const snap = annoLayout;
  annoLayout = null;
  if (!snap) return;
  dock.restoreTemporarySizes(); // a no-op after a profile switch or a manual root drag (those dropped the sizes already)
  if (snap.spWidth) sidePreview.restoreWidth(snap.spWidth);
  requestAnimationFrame(() => sidePreview.refit());
}

// ---- v1.2.18 Wave 3: Side Panel sketch & comment annotations, auto-queued to the next chat message.
// ONE pending composer attachment per annotated image (keyed by annotationTarget): every stroke / saved comment
// re-flattens it, an empty sketch removes it, its chip re-opens the editable drawing, and Send adds the flattened PNG
// plus the numbered "[Image annotations on ...]" block to the outgoing message.
const annotationEntry = (t) => S.attachments.find((a) => a.annotationTarget != null && a.annotationTarget === t) || null;
function annotateInSidePanel(t) {
  if (!t) return;
  setTab("chat");
  sidePreview.annotateImage(t, annotationEntry(t)?.annotationState || null);
}
function syncAnnotationAttachment(t, state, img) {
  const strokes = state?.strokes || [];
  const comments = state?.comments || [];
  const i = S.attachments.findIndex((a) => a.annotationTarget != null && a.annotationTarget === t);
  if (!hasAnnotation(strokes, comments)) { // cleared / undone to nothing -> the chip goes away
    if (i >= 0) {
      S.attachments.splice(i, 1);
      renderAttachments();
    }
    return;
  }
  const label = /^(?:data|blob):/i.test(String(t)) ? "image" : baseName(t);
  let flat = { dataUrl: "" };
  try {
    flat = flattenAnnotatedImage(img, strokes, comments);
  } catch { /* never break drawing over an export failure */ }
  const prev = i >= 0 ? S.attachments[i] : null;
  const entry = {
    annotationTarget: t, name: annotationFileName(t),
    dataUrl: flat.dataUrl || prev?.dataUrl || "",
    annotationNotes: formatAnnotationNotes(label, comments),
    annotationSummary: summarizeAnnotation(strokes, comments),
    annotationState: { strokes, comments },
  };
  if (i >= 0) S.attachments[i] = entry;
  else if (S.attachments.length >= 6) {
    toast("Attach up to six files per message — remove one to queue this sketch", { error: true });
    return;
  } else S.attachments.push(entry);
  renderAttachments();
}
/** Forget the draft for `t` (chip removed or message sent); an open Side Panel on it starts fresh. */
function dropAnnotationDraft(t) { if (t != null) sidePreview.resetAnnotation(t); }
$("#sidePreview").addEventListener("click", (e) => {
  if (e.target.closest(".sp-thread") && openImageFrom(e.target)) { e.preventDefault(); return; } // v1.2.15: full-window
  const link = e.target.closest("[data-link-kind]");
  if (link) {
    e.preventDefault();
    openLink(link.dataset.linkKind, link.dataset.href, link);
  }
});
// keyboard: Enter / Space on a focused chat image or image tile opens it full-window; other links open as before
for (const box of [$("#chatList"), $("#sidePreview")]) {
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if ((box.id === "chatList" || e.target.closest?.(".sp-thread")) && openImageFrom(e.target)) { e.preventDefault(); return; }
    const link = e.target.closest?.("[data-link-kind]");
    if (link) {
      e.preventDefault();
      openLink(link.dataset.linkKind, link.dataset.href, link);
    }
  });
}
function transcriptHtml(m) {
  const who = m.role === "user" ? (S.st?.settings?.displayName || "You") : m.role === "queen" ? "Queen Bee" : m.role === "worker" ? (m.meta?.direct ? (m.meta.modelLabel || "Direct model") : beeDisplayName(workerById(m.meta?.workerId) || { id: m.meta?.workerId, name: m.meta?.worker })) : m.role === "assistant" ? "Assistant" : "System";
  return `<div class="sp-msg ${esc(m.role)}"><div class="msg-head">${esc(who)}${msgTimeHtml(m.at)}</div><div class="msg-body">${m.role === "assistant" ? stepsHtml(m.meta) : ""}${md(msgText(m))}${stepChecklistHtml(m)}${attHtml(m)}</div></div>`;
}
function splitThread(t, { focus = true } = {}) {
  const th = S.st?.threads?.find((x) => x.id === t.id) || t;
  const loaded = threadMessagesLoaded(th.id); // v2.4.2 DAT-08: a compact snapshot's inactive thread loads on demand
  if (!loaded) ensureThreadMessages(th.id);
  sidePreview.showThread({ id: th.id, title: th.title, html: loaded ? (S.st?.messages?.[th.id] || []).map(transcriptHtml).join("") : `<div class="muted" data-chat-loading>Loading chat…</div>` });
  if (focus) setTab("chat");
}
async function goToThread(id) {
  const th = S.st?.threads?.find((x) => x.id === id);
  if (!th) return;
  if (th.projectId && th.projectId !== S.st.activeProjectId) await selectProject(th.projectId);
  openThread(id);
  setTab("chat");
}

// ==== Dialogs — every one of them ends with an answer, also when it is closed or replaced ====
// ---- small modals (rename / confirm / project settings), same look as the Layout "Save profile" dialog
// v1.2.26 audit R2: modal() dialogs now SETTLE on every way out. Before, a backdrop click or Escape only hid the
// dialog, so `await confirmBox(...)` / promptText() / folderPathModal() hung forever (and a 2nd dialog opened over a
// 1st one orphaned the 1st promise). They also trap Tab inside the dialog and give focus back to the opener on close.
let activeModal = null;
const MODAL_FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
function modalFocusables(root) {
  return [...root.querySelectorAll(MODAL_FOCUSABLE)].filter((el) => !el.hidden && !el.closest("[hidden]") && el.getClientRects().length > 0);
}
/** Keep Tab / Shift+Tab inside root (wraps around; pulls focus back in when it escaped). */
function trapModalTab(root, ev) {
  const els = modalFocusables(root);
  if (!els.length) {
    ev.preventDefault();
    return;
  }
  const first = els[0];
  const last = els[els.length - 1];
  const a = document.activeElement;
  if (!root.contains(a)) {
    ev.preventDefault();
    (ev.shiftKey ? last : first).focus();
    return;
  }
  if (ev.shiftKey && a === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && a === last) {
    ev.preventDefault();
    first.focus();
  }
}
/** Dismiss (Cancel) the open modal() dialog. true = there was one. */
function dismissActiveModal() {
  const m = activeModal;
  if (!m) return false;
  const live = Boolean(m.root?.isConnected);
  m.dismiss();
  if (activeModal === m)
    activeModal = null; // v2.6.1: one that closed itself (chat import) must not stay "open" forever
  return live;
}
/** v2.6.1: every writer of the shared #modalBack ends the dialog living there first (an overlay above it stays). */
function dismissHostedModal() {
  if (activeModal && (!activeModal.root?.isConnected || $("#modalBack").contains(activeModal.root)))
    dismissActiveModal();
}
function modal(html, { onDismiss = null, overlay = false } = {}) {
  const useOverlay = Boolean(overlay) || (!$("#modalBack").hidden && settings.isOpen);
  const back = useOverlay ? Object.assign(document.createElement("div"), { className: "modal-back modal-overlay" }) : $("#modalBack");
  if (useOverlay) document.body.appendChild(back);
  else dismissActiveModal(); // a dialog replaced by a newer one still settles (its awaiting caller gets "cancel")
  const ae = document.activeElement;
  const opener = ae && ae !== document.body && !back.contains(ae) ? ae : null;
  back.innerHTML = html;
  back.hidden = false;
  const root = back.firstElementChild;
  if (root) {
    if (!root.getAttribute("role")) root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
  }
  // An overlay remembers the dialog under it, so Escape and Tab belong to that one again when the overlay is gone.
  const prevActive = useOverlay ? activeModal : null;
  const rec = { root, settled: false };
  const close = () => {
    if (rec.settled) return;
    rec.settled = true;
    if (activeModal === rec) activeModal = prevActive;
    if (useOverlay) {
      back.remove();
    } else if (root && root.isConnected && root.parentNode === back) {
      back.hidden = true;
      back.innerHTML = "";
      back.onmousedown = null;
    }
    if (opener && opener.isConnected && typeof opener.focus === "function" && (useOverlay || back.hidden || !back.contains(document.activeElement))) {
      try { opener.focus({ preventScroll: true }); } catch { /* opener gone */ }
    }
  };
  rec.dismiss = () => {
    if (rec.settled) return;
    close();
    try { onDismiss?.(); } catch { /* caller's cancel */ }
  };
  activeModal = rec;
  back.onmousedown = (ev) => { if (ev.target === back) rec.dismiss(); };
  return { back, form: back.querySelector("form"), close, dismiss: rec.dismiss };
}
// Escape cancels / Tab stays inside the open modal() dialog (or Settings modal) (capture: runs before composer / panel key handlers)
document.addEventListener("keydown", (ev) => {
  const m = activeModal;
  if (m && !ev.defaultPrevented) {
    if (!m.root?.isConnected) {
      dismissActiveModal();
      return;
    } // replaced by Settings etc.: settle it, let the key through
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      m.dismiss();
      return;
    }
    if (ev.key === "Tab") trapModalTab(m.root, ev);
    return;
  }
  if (!ev.defaultPrevented && settings.isOpen && ev.key === "Tab") {
    const dlg = $("#modalBack .modal");
    if (dlg) trapModalTab(dlg, ev);
  }
}, true);
function promptText({ title, label, value = "", ok = "Save", max = 200, overlay = false }) {
  return new Promise((resolve) => {
    const { back, form, close } = modal(`<form class="modal small" role="dialog" aria-modal="true"><h3>${esc(title)}</h3><label class="field">${esc(label)}<input name="v" required maxlength="${max}" value="${esc(value)}"></label><div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">${esc(ok)}</button></div></form>`, { onDismiss: () => resolve(null), overlay });
    form.v.focus();
    form.v.select();
    back.querySelector("[data-x]").onclick = () => {
      close();
      resolve(null);
    };
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const v = form.v.value.trim();
      if (!v) return;
      close();
      resolve(v);
    };
  });
}
function promptColor({ title = "Custom color", value = "#8ab4f8", ok = "Apply", onPreview = null, overlay = false } = {}) {
  const QUICK = ["#ff8a3d", "#ff5c77", "#f5b942", "#34d399", "#2dd4bf", "#818cf8", "#f472b6", "#e5e7eb"];
  const init = /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : "#8ab4f8";
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const { back, form, close } = modal(
      `<form class="modal small br-color-modal" role="dialog" aria-modal="true">
        <h3>${esc(title)}</h3>
        <div class="br-cp-row">
          <input type="color" name="c" class="br-cp-wheel" value="${esc(init)}" aria-label="Pick custom color">
          <input type="text" name="hex" class="br-cp-hex" value="${esc(init)}" maxlength="7" spellcheck="false" autocomplete="off" placeholder="#rrggbb" aria-label="Hex color">
        </div>
        <div class="br-cp-swatches">${QUICK.map((h) => `<button type="button" class="br-cp-sw" data-cp-hex="${h}" style="background:${h}" aria-label="Use ${h}" title="${h}"></button>`).join("")}</div>
        <div class="set-actions"><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">${esc(ok)}</button></div>
      </form>`,
      { onDismiss: () => done(null), overlay },
    );
    const wheel = form.c;
    const hex = form.hex;
    const msg = back.querySelector("[data-msg]");
    const setHex = (h) => {
      const clean = h.toLowerCase();
      wheel.value = clean;
      hex.value = clean;
      msg.textContent = "";
      try { onPreview?.(clean); } catch { /* ignore */ }
    };
    wheel.addEventListener("input", () => setHex(wheel.value));
    hex.addEventListener("input", () => {
      const v = hex.value.trim();
      const full = v.startsWith("#") ? v : `#${v}`;
      if (/^#[0-9a-f]{6}$/i.test(full)) {
        wheel.value = full.toLowerCase();
        msg.textContent = "";
        try { onPreview?.(full.toLowerCase()); } catch { /* ignore */ }
      }
    });
    back.querySelectorAll("[data-cp-hex]").forEach((b) => b.addEventListener("click", () => setHex(b.dataset.cpHex)));
    back.querySelector("[data-x]").onclick = () => {
      close();
      done(null);
    };
    form.onsubmit = (ev) => {
      ev.preventDefault();
      const raw = hex.value.trim();
      const full = raw.startsWith("#") ? raw : `#${raw}`;
      if (!/^#[0-9a-f]{6}$/i.test(full)) {
        msg.textContent = "Enter a 6-digit hex color like #ff8a3d";
        return;
      }
      close();
      done(full.toLowerCase());
    };
    hex.focus();
    hex.select();
  });
}
function confirmBox({ title, text, ok = "Delete", danger = true, overlay = false }) {
  return new Promise((resolve) => {
    const { back, form, close } = modal(`<form class="modal small" role="dialog" aria-modal="true"><h3>${esc(title)}</h3><p class="modal-text">${esc(text)}</p><div class="set-actions"><span class="set-msg"></span><button type="button" class="btn" data-x>Cancel</button><button class="btn ${danger ? "danger" : "primary"}" data-ok>${esc(ok)}</button></div></form>`, { onDismiss: () => resolve(false), overlay });
    back.querySelector("[data-ok]").focus();
    back.querySelector("[data-x]").onclick = () => {
      close();
      resolve(false);
    };
    form.onsubmit = (ev) => {
      ev.preventDefault();
      close();
      resolve(true);
    };
  });
}

// ==== Chat and project actions — rename, answer again, fork, delete, settings ====
// ---- thread actions
async function updateThreadMeta(t, patch) {
  try {
    await api(`/api/threads/${encodeURIComponent(t.id)}/update`, patch);
    await refreshState();
    if ("archived" in patch) toast(patch.archived ? `Archived '${t.title}'` : `Unarchived '${t.title}'`, { ms: 1600 });
    else if ("projectId" in patch)
      toast(patch.projectId ? `Moved to ${S.st?.projects?.find((p) => p.id === patch.projectId)?.name || "project"}` : "Moved out of its project", { ms: 1800 });
  } catch (e) { failToast(e); }
}
async function renameThread(t) {
  const v = await promptText({ title: "Rename thread", label: "Thread name", value: t.title });
  if (v && v !== t.title) await updateThreadMeta(t, { title: v });
}
async function regenerateReply(replyIndex) {
  const tid = S.threadId;
  if (!tid) return;
  if (S.busy.has(tid)) {
    toast("Wait for the active turn to finish before regenerating", { error: true });
    return;
  }
  const msgs = S.st?.messages?.[tid] || [];
  const userIdx = findPrecedingUserIndex(msgs, replyIndex);
  if (userIdx < 0) {
    toast("No preceding user prompt found to regenerate", { error: true });
    return;
  }
  const userMsg = msgs[userIdx];
  const text = String(userMsg?.text || "").trim();
  if (!text) {
    toast("Cannot regenerate from an empty prompt", { error: true });
    return;
  }
  S.editing = null;
  setThreadBusy(tid, true);
  setThinking(tid, currentThread()?.directModel ? "direct" : "thinking");
  renderChat();
  try {
    const r = await api(`/api/threads/${encodeURIComponent(tid)}/edit-resend`, { index: userIdx, text });
    if (r?.threadId && r.threadId !== tid) {
      clearThinking(tid);
      setThreadBusy(tid, false, { now: true });
      S.threadId = r.threadId;
      localStorage.setItem("hmd_thread", r.threadId);
      setThreadBusy(r.threadId, true);
      setThinking(r.threadId, "thinking");
    }
    await refreshState();
  } catch (e) {
    clearThinking(tid);
    setThreadBusy(tid, false, { now: true });
    toast(e.message || "Regenerate failed", { error: true });
    renderChat();
  }
}
/**
 * v2.5.0 (MOD-01): non-destructive "Retry with <model>" on an unsupported-model notice. Posts the notice id + its explicit
 * fallbackModel to POST /api/threads/:id/retry-model, which re-sends that failed run's own prompt as a NEW message —
 * never through edit-resend, so no later message is truncated and no CLI session is cleared.
 */
async function retryUnsupportedModel(noticeIndex) {
  const tid = S.threadId;
  if (!tid) return;
  if (S.busy.has(tid)) {
    toast("Wait for the active turn to finish before retrying", { error: true });
    renderChat();
    return;
  }
  const notice = (S.st?.messages?.[tid] || [])[noticeIndex];
  const um = notice?.meta?.unsupportedModel;
  if (!notice?.id || !um?.retryModel) {
    toast("No fallback model was suggested for this run", { error: true });
    return;
  }
  try {
    await api(`/api/threads/${encodeURIComponent(tid)}/retry-model`, { messageId: notice.id, fallbackModel: um.retryModel });
    await refreshState();
  } catch (e) {
    toast(e.message || "Retry failed", { error: true });
    renderChat();
  }
}
async function forkThread(t, upToMessageIndex) {
  if (!t) return;
  try {
    const f = await api(`/api/threads/${encodeURIComponent(t.id)}/fork`, Number.isInteger(upToMessageIndex) ? { upToMessageIndex } : {});
    await refreshState();
    await goToThread(f.id);
    toast(`Forked into '${f.title}' (${f.messageCount} message${f.messageCount === 1 ? "" : "s"})`, { ms: 2200 });
  } catch (e) { failToast(e); }
}
async function deleteThread(t) {
  if (!(await confirmBox({ title: "Delete thread?", text: `'${t.title}' and all of its messages will be permanently deleted.`, ok: "Delete" }))) return;
  try {
    await apiDelete(`/api/threads/${encodeURIComponent(t.id)}`);
    // v1.2.26: text / images typed in the deleted thread go with it (never into the fallback thread renderSidebar picks).
    if (S.threadId === t.id) {
      composer.value = ""; S.attachments = [];
      renderAttachments(); composer.dispatchEvent(new Event("input")); autosizeComposer();
      S.threadId = null; localStorage.removeItem("hmd_thread");
    }
    S.drafts.delete(t.id);
    composerMemory.forget(t.id);
    saveThreadScroll(t.id, null);
    if (sidePreview.threadId === t.id) sidePreview.close();
    await refreshState();
    toast("Thread deleted", { ms: 1500 });
  } catch (e) { failToast(e); }
}

// ---- project actions
async function updateProjectMeta(p, patch) {
  try { await api(`/api/projects/${encodeURIComponent(p.id)}/update`, patch); await refreshState(); } catch (e) { failToast(e); }
}
async function removeProject(p) {
  if (!(await confirmBox({ title: "Remove project?", text: `'${p.name}' is removed from Hivemind Desktop only. No files or folders on disk are touched, and its threads are kept as unassigned chats.`, ok: "Remove" }))) return;
  try {
    const r = await apiDelete(`/api/projects/${encodeURIComponent(p.id)}`);
    if (S.st) S.st.activeProjectId = r.activeProjectId;
    await refreshState();
    loadGit();
    loadPlanned();
    toast(`Removed ${p.name} (files on disk untouched)`, { ms: 2200 });
  } catch (e) { failToast(e); }
}
function projectSettings(p) {
  let extras = Array.isArray(p.extraFolders) ? [...p.extraFolders] : [];
  const { back, form, close } = modal(`<form class="modal small"><h3>Project settings</h3>
    <label class="field">Name<input name="name" required maxlength="120" value="${esc(p.name)}"></label>
    <label class="field" style="margin-top:10px">Folder<input name="path" readonly value="${esc(p.path)}"><small>${p.plannedPath ? `planned.md: ${esc(baseName(p.plannedPath))} is tracked` : "No planned.md in this folder"}</small></label>
    <div class="field" style="margin-top:10px">
      <span>Extra folders (always allowed for bees)</span>
      <div data-extras style="display:flex;flex-direction:column;gap:4px;margin:4px 0"></div>
      <span class="path-row">
        <input type="text" data-extra-in placeholder="${IN_SHELL ? "Browse or paste a companion folder path" : "Full path to an extra folder"}" autocomplete="off" spellcheck="false">
        ${IN_SHELL ? `<button type="button" class="btn path-browse" data-extra-browse>Browse…</button>` : ""}
        <button type="button" class="btn" data-extra-add>Add</button>
      </span>
      <small>Companion folders (for example notes, docs, or a second repo) are always open to Queen Bee and workers without permission cards.</small>
    </div>
    <label class="chk" style="margin-top:10px"><input type="checkbox" name="pinned" ${p.pinned ? "checked" : ""}> Pin to the top of the project list</label>
    <div class="set-actions"><button type="button" class="btn" data-open>Open in File Explorer</button><button type="button" class="btn" data-copy>Copy path</button><span class="set-msg err" data-msg></span><button type="button" class="btn" data-x>Cancel</button><button class="btn primary">Save</button></div>
  </form>`);
  form.name.focus();
  const extrasBox = back.querySelector("[data-extras]");
  const extraIn = back.querySelector("[data-extra-in]");
  const renderExtras = () => {
    extrasBox.innerHTML = extras.length
      ? extras.map((f, i) => `<div style="display:flex;align-items:center;gap:6px;padding:3px 7px;border:1px solid var(--line);border-radius:6px;font-size:11px"><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(f)}">${esc(f)}</span><button type="button" class="btn" data-extra-rm="${i}" style="padding:1px 6px;min-height:0" title="Remove extra folder">×</button></div>`).join("")
      : `<small style="opacity:.7">No extra folders linked yet.</small>`;
    extrasBox.querySelectorAll("[data-extra-rm]").forEach((b) => (b.onclick = () => {
      extras.splice(Number(b.dataset.extraRm), 1);
      renderExtras();
    }));
  };
  const pushExtra = (raw) => {
    const v = String(raw || "").trim();
    if (!v) return true;
    if (v.toLowerCase() === String(p.path || "").toLowerCase()) {
      back.querySelector("[data-msg]").textContent = "Already the main project folder";
      return false;
    }
    if (!extras.some((x) => x.toLowerCase() === v.toLowerCase())) extras.push(v);
    extraIn.value = "";
    back.querySelector("[data-msg]").textContent = "";
    renderExtras();
    return true;
  };
  renderExtras();
  back.querySelector("[data-extra-add]").onclick = () => pushExtra(extraIn.value);
  extraIn.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      pushExtra(extraIn.value);
    }
  });
  const extraBrowse = back.querySelector("[data-extra-browse]");
  if (extraBrowse) extraBrowse.onclick = async () => {
    try {
      const dir = await shellInvoke("win_pick_folder", { title: "Select extra project folder" });
      if (typeof dir === "string" && dir) pushExtra(dir);
    } catch (err) { back.querySelector("[data-msg]").textContent = `Folder picker: ${err?.message || err}`; }
  };
  back.querySelector("[data-x]").onclick = close;
  back.querySelector("[data-open]").onclick = () => openExplorer(p.path, p.id);
  back.querySelector("[data-copy]").onclick = () => copyText(p.path, "project path");
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    // v1.2.26 audit: a rejected extra folder keeps the dialog open so its message is actually seen
    if (extraIn.value.trim() && pushExtra(extraIn.value) === false) return;
    const patch = {};
    if (form.name.value.trim() && form.name.value.trim() !== p.name) patch.name = form.name.value.trim();
    if (form.pinned.checked !== Boolean(p.pinned)) patch.pinned = form.pinned.checked;
    const prevExtras = Array.isArray(p.extraFolders) ? p.extraFolders : [];
    if (extras.length !== prevExtras.length || extras.some((x, i) => x !== prevExtras[i])) patch.extraFolders = extras;
    if (!Object.keys(patch).length) {
      close();
      return;
    }
    try {
      await api(`/api/projects/${encodeURIComponent(p.id)}/update`, patch);
      close();
      await refreshState();
      loadPlanned();
      toast("Project saved", { ms: 1400 });
    }
    catch (err) {
      back.querySelector("[data-msg]").textContent = err.message;
    }
  };
}

// ---- layout reset (dock header menu)
async function resetLayout() {
  const l = layoutNow();
  const name = isBuiltinProfile(l.active) ? l.active : DEFAULT_PROFILE;
  if (!(await confirmBox({ title: "Reset layout?", text: `Reset '${name}' to its default panel arrangement? Your other layout profiles are kept.`, ok: "Reset", danger: true })))
    return;
  commitLayout(deleteProfile({ ...l, active: name }, name), { profileChange: true });
  toast(`Layout '${name}' reset`, { ms: 1800 });
}

// ==== Right-click menus and spelling ====
// ---- the actions every context menu can call (web/menu_items.js)
// ---- offline spelling engine (lazy-loaded on first editable focus/right-click; 0 ms boot cost)
const spellEngine = createSpellEngine();
const spellCtl = createSpellController({
  engine: spellEngine,
  composer: $("#composer"),
  undoRow: $("#spellUndo"),
  isAutoCorrectEnabled: () => S.st?.settings?.spellAutoCorrect !== false,
  onAddWord: (word) => {
    api("/api/settings", { spellDictionaryAdd: word })
      .then((saved) => {
        if (S.st && saved && typeof saved === "object") S.st.settings = saved;
        // v1.2.31: a state refresh that raced the save must not leave the new word flagged again
        if (saved && Array.isArray(saved.spellDictionary)) spellEngine.setPersonalWords(saved.spellDictionary);
      })
      .catch((err) => toast(err.message, { error: true }));
  },
  // Right-click suggestion picks become learned auto-corrections (merged server-side; never clobbers other settings)
  onLearnCorrection: (typo, correction) => {
    api("/api/settings", { spellLearnedSet: { typo, correction } })
      .then((saved) => {
        if (S.st && saved && typeof saved === "object") S.st.settings = saved;
        if (saved && saved.spellLearned && typeof saved.spellLearned === "object")
          spellEngine.setLearnedCorrections(saved.spellLearned);
      })
      .catch((err) => toast(err.message, { error: true }));
  },
  onOpenMenuRefresh: (target, evt) => {
    if (!ctxMenu.isOpen || !target?.isConnected) return;
    if (menuSelectTarget !== target && !target.contains(menuSelectTarget)) return;
    const items = ctxMenu.itemsFor(menuSelectTarget || target, evt || {});
    if (!items.length) return;
    let x = evt?.clientX || 0;
    let y = evt?.clientY || 0;
    if (!x && !y) {
      const r = target.getBoundingClientRect();
      x = r.left + 12;
      y = r.bottom - 4;
    }
    ctxMenu.open(items, x, y);
  },
});
// v1.3.26: chat boxes marked data-hmd-spell get Hivemind's own red underlines (native WebView2 spellcheck OFF there)
const spellMarks = createSpellUnderlines({ engine: spellEngine, isEnabled: () => S.st?.settings?.spellCheck !== false });

const menuCtx = {
  panelBackground: (id) => backgrounds.menu(id), // v1.2.30 right-click "Background ▸" on every dock panel
  projects: () => S.st?.projects || [], copy: (text, what) => copyText(text, what),
  readAloud: (id, text) => S.voice?.readAloud(id, text),
  stopReadAloud: () => S.voice?.stopReadAloud(),
  readingId: () => S.voice?.readingId || null,
  openThread: (t) => goToThread(t.id), splitThread, updateThread: updateThreadMeta, renameThread, forkThread: (t) => forkThread(t), deleteThread,
  updateProject: updateProjectMeta, newChatInProject, openExplorer: (p, projectId) => openExplorer(p, projectId), projectSettings, removeProject,
  openDefault, attachContext, copyFileContents, openSidePanel: (t) => sidePreview.showImage(t), annotateSidePanel: (t) => annotateInSidePanel(t), saveImage, openExternal, openInBrowser: (u) => openInBuiltinBrowser(u),
  quote(text) {
    const q = String(text).split("\n").map((l) => `> ${l}`).join("\n");
    const v = composer.value.replace(/\s+$/, "");
    composer.value = `${v ? `${v}\n\n` : ""}${q}\n\n`;
    setTab("chat");
    composer.dispatchEvent(new Event("input"));
    composer.focus();
    composer.setSelectionRange(composer.value.length, composer.value.length);
  },
  forkFrom: (index) => forkThread(currentThread(), index),
  inspectBee: (w) => inspectWorker(w.id),
  // v1.2.2 Direct Bee Steering: select that bee in the composer steer dropdown and focus the chat box.
  steerBee: (w) => { setTab("chat"); if (composerMenu.selectSteer(w.id)) composer.focus(); },
  stopBee: (w) => stopWorker(w.id, w.status === "working" ? "Worker stopped" : "Queued bee cancelled"),
  popout: (id) => openPopout(id), isLocked: () => Boolean(layoutNow().locked), setLocked: (on) => setLocked(on),
  closePanel: (id) => dock.close(id) || (isChatPane(id) && dock.closePane(id)), resetLayout,
  // v1.2.3 docking: edge tabs, strips, rails, docked list, undo; the active project's pane toggle
  dockPanel: (id) => dock.dockPanel(id), collapsePanel: (id, on) => dock.collapse(id, on), stepRail: (id) => dock.stepRail(id),
  paneState: (id) => dock.paneState(id), dockedPanels: () => dock.dockedPanels(), openDocked: (path) => dock.openPath(path),
  autoHideState: (id) => (POPOUT ? null : autoHide?.state(id) ?? null), toggleAutoHide: (id) => autoHide?.toggle(id), // v1.2.34
  topBarAutoHideState: () => (POPOUT ? null : Boolean(topBarAutoHide?.enabled)), toggleTopBarAutoHide: () => topBarAutoHide?.toggle(), // v1.3.0 Wave 6
  undoLayout: () => dock.undo(), canUndoLayout: () => dock.canUndo(),
  isActiveProject: (p) => p?.id === S.st?.activeProjectId,
  editResend: (index) => startEdit(index), regenerate: (index) => regenerateReply(index), isBusy: () => S.busy.has(S.threadId), // v1.2.5 Edit & Resend + v1.3.0 Regenerate
  exportMarkdown: (t) => exportThreadMarkdown(t), // v1.2.3 Wave 2
  copyHandoff: (t) => copyHandoffPrompt(t), // v1.2.8 Antigravity Catch-Up Handoff
  // v1.2.5: dark edit menu (text fields / selected text), divider lines, top bar
  spellItems: (st, evt) => spellCtl.menuItems(st, evt),
  fixGrammar: () => triggerGrammarFix(),
  isGrammarBusy: () => Boolean(grammarAbort),
  canFixGrammar: (st) => Boolean(String(st?.field?.value ?? composer.value ?? "").trim()),
  fixGrammarHint: () => { const sc = shortcutFor(keybindRows, "hive.fixGrammar"); return sc ? prettyShortcut(sc) : "Alt+Shift+G"; },
  cut: (st) => editCommand("cut", st), copySelection: (st) => copyText(st.selection, "selection"), paste: (st) => pasteInto(st.field), selectAll: (st) => selectAllIn(st),
  dividerAction: (name) => dock.dividerAction(name, menuSplitter), toggleLayoutEditor: () => toggleLayoutEditor(),
  quickSearch: () => quickSearch.open(), openSettings: () => settings.open("appearance"), quitApp: () => quitApp(),
};
let menuSplitter = null; // the divider line a divider menu was opened on
let menuSelectTarget = null; // where "Select All" applies outside a text field
function editCommand(cmd, st) {
  const f = st?.field;
  if (f?.isConnected) { try { f.focus({ preventScroll: true }); } catch { /* gone */ } }
  try { if (document.execCommand(cmd)) return; } catch { /* unsupported */ }
  if (cmd === "cut" && f && st.selection && "value" in f) {
    copyText(st.selection, "selection");
    const a = f.selectionStart;
    f.setRangeText("", a, f.selectionEnd, "end");
    f.dispatchEvent(new Event("input", { bubbles: true }));
  }
}
async function pasteInto(f) {
  if (!f?.isConnected) return;
  try { f.focus({ preventScroll: true }); } catch { /* gone */ }
  let text = null;
  try { text = await navigator.clipboard.readText(); } catch { text = null; }
  if (text == null) {
    try { if (document.execCommand("paste")) return; } catch { /* blocked */ }
    toast("Press Ctrl+V to paste", { ms: 1600 });
    return;
  }
  // Inserted like typed text, so Ctrl+Z still works. Setting the value directly would lose the undo history.
  try { if (document.execCommand("insertText", false, text)) return; } catch { /* fall through */ }
  if ("value" in f) {
    f.setRangeText(text, f.selectionStart ?? f.value.length, f.selectionEnd ?? f.value.length, "end");
    f.dispatchEvent(new Event("input", { bubbles: true }));
  }
}
function selectAllIn(st) {
  const f = st?.field;
  if (f?.isConnected) {
    try {
      f.focus({ preventScroll: true });
      if (typeof f.select === "function") f.select(); else document.execCommand("selectAll");
    } catch { /* gone */ }
    return;
  }
  const host = menuSelectTarget?.closest?.(".msg-body, .dock-body, .dpanel") || menuSelectTarget;
  if (!host?.isConnected) return;
  const r = document.createRange();
  r.selectNodeContents(host);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}
/** The dock pane a node sits in (its active panel id), or null. */
const paneIdOf = (el) => {
  const id = el?.closest?.(".dock-pane")?.dataset.active;
  return isPanelId(id) ? id : null;
};

// ---- context menus on every key surface (most specific selector first)
const ctxMenu = createContextMenu({
  onError: (e) => failToast(e),
  prepare: (target, e) => spellCtl.prepareForMenu(target, e),
  // v1.3.1: dual-surface pixel-aligned mirror — host DOM renders at the EXACT cursor (x, y) and any portion
  // overlapping the live Browser mirrors 1:1 into the Browser's closed Shadow DOM (zero Win32 popups, zero video freeze).
  overlayMenu: {
    liveStage: () => (OVERLAY_MENU_SUPPORTED() ? browserPanel.liveStageInfo() : null),
    sync: (opts) => browserPanel.syncOverlayMenu(opts),
    hover: (level, active, subOpen) => browserPanel.hoverOverlayMenu(level, active, subOpen),
    hide: () => browserPanel.hideOverlayMenu(),
  },
  // v1.2.5: never the white native WebView2 menu. Text fields / selected text: Cut / Copy / Paste / Select All first.
  edit: (st, target) => { menuSelectTarget = target; return editMenu(st, menuCtx); },
  // specific menus inside a pane (thread, message, link, bee...) get a "Panel ›" submenu with the pane's full menu
  wrap: (items, el, e, selector) => {
    const id = POPOUT ? null : paneIdOf(el);
    return id && !PANE_LEVEL_SELECTORS.has(selector) ? [...items, "-", panelSubmenu(id, menuCtx), ...[autoHideItem(id, menuCtx)].filter(Boolean)] : items;
  },
  // anything else: the pane's full panel menu (body, empty space, charts, cards...), the top-bar menu, or (pop-outs,
  // modals) the edit menu only — the native menu is suppressed either way
  fallback: (target) => {
    menuSelectTarget = target;
    if (target.closest("#quickLaunch")) return quickLaunch?.menu() || null;
    if (target.closest("#modalBack, .modal, .qs-back, [class^=\"qt-\"]")) return null;
    const id = POPOUT ? null : paneIdOf(target);
    if (id) return panelMenu(id, menuCtx);
    if (!POPOUT && target.closest(".topbar, .topbar-ah, #tabs, .tabs, .edge-bar, .dock-edges")) return topBarMenu(menuCtx);
    return null;
  },
});
const PANE_LEVEL_SELECTORS = new Set([".dock-head", ".dock-splitter", "#quickLaunch .ql-item[data-ql]", ".br-tabs [data-br-tab]", ".br-tabs [data-br-group]", ".br-tabs .br-newtab", ".br-bbar [data-bm-id]", ".br-bar", ".br-tabs", ".br-ah-strip"]);
ctxMenu
  .register(".br-tabs [data-br-tab]", (el) => browserPanel.tabMenu(el.dataset.brTab)) // v1.3.0 browser tabs + groups
  .register(".br-tabs [data-br-group]", (el) => browserPanel.groupMenu(el.dataset.brGroup))
  .register(".br-tabs .br-newtab", () => browserPanel.newTabMenu())
  .register(".br-bbar [data-bm-id]", (el) => browserPanel.bookmarkMenu(el.dataset.bmId))
  .register(".br-bar", () => browserPanel.barMenu())
  .register(".br-tabs", () => browserPanel.barMenu())
  .register(".br-ah-strip", () => browserPanel.barMenu())
  .register("#quickLaunch .ql-item[data-ql]", (el) => quickLaunch?.menu(el.dataset.ql) || null)
  .register("[data-link-kind]", (el) => {
    const k = el.dataset.linkKind;
    const t = el.dataset.href;
    return k === "web" ? webLinkMenu(t, menuCtx) : k === "image" ? imageMenu(t, menuCtx) : k === "file" ? fileLinkMenu(t, menuCtx) : null;
  })
  .register("img.att-img", (el) => imageMenu(el.dataset.src || el.getAttribute("src"), menuCtx))
  .register("#chatList .msg[data-mi]", (el, e) => {
    const msgs = S.st?.messages?.[S.threadId] || [];
    const idx = Number(el.dataset.mi);
    const m = msgs[idx];
    if (!m) return null;
    const pre = e.target.closest(".msg-body pre, .wcard-b pre");
    const isReply = m.role === "queen" || m.role === "assistant" || (m.role === "worker" && m.meta?.direct === true);
    return messageMenu({ id: readMsgKey(S.threadId, idx, m), text: m.text, index: idx, code: pre ? pre.textContent : null, role: m.role, canRegenerate: isReply && findPrecedingUserIndex(msgs, idx) >= 0 }, menuCtx);
  })
  .register("#threadList li[data-id]", (el) => { const t = S.st?.threads?.find((x) => x.id === el.dataset.id); return t ? threadMenu(t, menuCtx) : null; })
  .register("#threadList li.proj-group[data-proj-id]", (el) => { const p = S.st?.projects?.find((x) => x.id === el.dataset.projId); return p ? projectMenu(p, menuCtx) : null; })
  .register("#bees .bz-card[data-id]", (el) => { const w = (S.st?.workers || []).find((x) => x.id === el.dataset.id); return w ? beeMenu(w, menuCtx) : null; });
if (!POPOUT) ctxMenu.register(".dock-head", (el, e) => {
  const id = e.target.closest(".dock-tab")?.dataset.panel || el.closest(".dock-pane")?.dataset.active;
  return isPanelId(id) ? panelMenu(id, menuCtx) : null;
});
// v1.2.5: right-click a divider line: Expand / Shrink <pane>, Split Evenly, Dock either side, Swap, Lock, Editor, Reset
if (!POPOUT) ctxMenu.register(".dock-splitter", (el) => {
  const info = dock.dividerInfo(el);
  if (!info) return null;
  menuSplitter = el;
  return dividerMenu(info, menuCtx);
});
// F2 renames the open thread (the hint shown in the thread menu)
window.addEventListener("keydown", (e) => {
  if (e.key !== "F2" || e.ctrlKey || e.altKey || e.metaKey || ctxMenu.isOpen || !$("#modalBack").hidden) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable)
    return;
  const t = currentThread();
  if (t) {
    e.preventDefault();
    renameThread(t);
  }
});

// ==== Chat box — slash commands, height, keys, grammar and Stop ====
const composer = $("#composer");
let browseCommands = false;
let slashSel = 0;
let slashItems = [];
function slashMatches() {
  const v = composer.value;
  const m = /^(?:\/[a-z]+\s+){0,2}(\/[\w.-]*)$/i.exec(v.slice(0, composer.selectionStart));
  if (!browseCommands && !m) return null;
  const q = browseCommands ? "/" : m[1].toLowerCase();
  const rows = (S.st?.slashCommands || []).filter((r) => r.cmd.startsWith(q));
  const seen = new Set();
  const builtins = rows.filter((r) => {
    const k = r.kind === "provider" ? r.provider : r.cmd;
    if (seen.has(k) && !r.cmd.startsWith(q + "")) return false;
    seen.add(k);
    return true;
  });
  // v1.2: every enabled skill is a /<skill-name> trigger (its SKILL.md is attached to the Queen / worker prompt).
  const taken = new Set(rows.map((r) => r.cmd));
  const skillSeen = new Set();
  const skills = (S.ext?.skills || []).filter((sk) => sk.enabled && `/${sk.slug}`.startsWith(q) && !taken.has(`/${sk.slug}`) && !skillSeen.has(sk.slug) && skillSeen.add(sk.slug))
    .slice(0, 30).map((sk) => ({ cmd: `/${sk.slug}`, kind: "skill", label: sk.description || sk.name, available: true, aliases: [SOURCE_BADGE[sk.source] || sk.source] }));
  // v2.4 Wave C1: `/batch` (fan-out with an inline Preview card before anything dispatches)
  const commands = BATCH_SLASH_ROW.cmd.startsWith(q) && !taken.has(BATCH_SLASH_ROW.cmd) ? [BATCH_SLASH_ROW] : [];
  return [...builtins, ...commands, ...skills];
}
function renderSlash() {
  const pop = $("#slashPop");
  const rows = slashMatches();
  if (!rows || !rows.length) {
    pop.hidden = true;
    slashItems = [];
    return;
  }
  slashItems = rows;
  slashSel = Math.min(slashSel, rows.length - 1);
  pop.innerHTML = rows.map((r, i) => `<div class="slash-item${i === slashSel ? " sel" : ""}${r.kind === "skill" ? " skill" : ""}" data-i="${i}"><span class="dot${r.available ? " on" : ""}" title="${r.available ? "ready" : r.available === false ? "not installed / unavailable" : "unknown"}"></span><span class="cmd">${esc(r.cmd)}</span><span>${esc(r.label)}</span><span class="alias">${esc((r.aliases || []).join(" "))}</span></div>`).join("");
  pop.hidden = false;
  renderGhost();
}
function acceptSlash(i = slashSel) {
  const r = slashItems[i];
  if (!r) return;
  if (browseCommands) {
    const lead = splitLead(composer.value);
    if (r.kind === "provider") lead.prov = r.cmd;
    else if (r.kind === "effort") lead.effort = r.cmd;
    else lead.rest = r.cmd + " " + lead.rest;
    composer.value = joinLead(lead);
    composer.setSelectionRange(composer.value.length, composer.value.length);
  } else {
    const pos = composer.selectionStart;
    const before = composer.value.slice(0, pos).replace(/\/[\w.-]*$/i, r.cmd + " ");
    composer.value = before + composer.value.slice(pos);
    composer.selectionStart = composer.selectionEnd = before.length;
  }
  composer.dispatchEvent(new Event("input"));
  $("#slashPop").hidden = true;
  composer.focus();
  autosizeComposer();
}
composer.addEventListener("input", () => {
  browseCommands = false;
  slashSel = 0;
  renderSlash();
  autosizeComposer();
  renderGhost();
  queueDraftSave();
});
// v1.2.1 slimline chat box: one row (~42 px) by default, auto-grows with the text up to COMPOSER_MAX_PX (then scrolls),
// shrinks back when cleared / sent. The #composerResize divider sets a manual height (kept until double-click reset or
// dragged back down to the slim size).
const COMPOSER_MIN_PX = 40; const COMPOSER_MULTI_MIN_PX = 34; const COMPOSER_MAX_PX = 240;
let composerManual = (() => { const v = Number(localStorage.getItem("hmd_composer_h")); return v >= COMPOSER_MULTI_MIN_PX ? v : null; })();
function autosizeComposer() {
  const box = $("#composerBox");
  const wantManual = composerManual != null && composerManual >= COMPOSER_MULTI_MIN_PX;
  if (wantManual || composer.value.includes("\n")) {
    box.classList.add("multi");
    composer.style.height = "auto";
    applyComposerHeight(composer.scrollHeight, true);
    return;
  }
  if (!composer.value) {
    box.classList.remove("multi");
    applyComposerHeight(COMPOSER_MIN_PX, false);
    return;
  }
  const wasMulti = box.classList.contains("multi");
  // Measured in the one-row form first. The tall form is wider, so measuring there would make the box flip back and forth.
  if (wasMulti) box.classList.remove("multi");
  composer.style.height = "auto";
  const inlineH = composer.scrollHeight;
  if (inlineH > COMPOSER_MIN_PX + 4) {
    box.classList.add("multi");
    composer.style.height = "auto";
    applyComposerHeight(composer.scrollHeight, true);
  } else {
    applyComposerHeight(inlineH, false);
  }
}
/** v1.2.13: size the composer for a known text height `content` (no measuring: the divider drag reuses one reading). */
function applyComposerHeight(content, forceMulti = false) {
  const multi = Boolean(forceMulti) || (composerManual != null && composerManual >= COMPOSER_MULTI_MIN_PX) || content > COMPOSER_MIN_PX + 4;
  const floor = multi ? COMPOSER_MULTI_MIN_PX : COMPOSER_MIN_PX;
  const base = multi && !composer.value ? COMPOSER_MULTI_MIN_PX : content;
  const auto = Math.max(floor, Math.min(COMPOSER_MAX_PX, base));
  const h = composerManual != null ? Math.max(composerManual, auto) : auto;
  composer.style.height = `${h}px`;
  composer.style.overflowY = base > h + 1 ? "auto" : "hidden";
  $("#composerBox").classList.toggle("multi", multi);
  if (!$("#composerGhost")?.hidden) renderGhost();
}
{
  const grip = $("#composerResize");
  // v1.2.10: shared divider lifecycle (stopPropagation + idempotent endResize on release / cancel / blur / Escape)
  grip.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // v1.2.13: start height, max height and the text's own height are read ONCE on press (none of them change while
    // the line is dragged); pointermoves only store the latest y and one height write lands per animation frame.
    const z = cssZoom(composer);
    const y0 = e.clientY;
    const h0 = composer.getBoundingClientRect().height / z;
    const maxH = Math.max(COMPOSER_MAX_PX, Math.round((($("#view-chat").getBoundingClientRect().height / z) || 600) * 0.7));
    const prevH = composer.style.height; composer.style.height = "auto"; const content = composer.value ? composer.scrollHeight : COMPOSER_MIN_PX; composer.style.height = prevH;
    const snapMin = $("#composerBox").classList.contains("multi") ? COMPOSER_MULTI_MIN_PX : COMPOSER_MIN_PX + 1;
    let y = y0;
    const frame = frameCoalescer(() => { const h = Math.round(Math.max(0, Math.min(maxH, h0 + (y0 - y) / z))); composerManual = h < snapMin ? null : h; applyComposerHeight(content); });
    beginResize(e, grip, {
      axis: "y",
      onMove: (ev) => { y = ev.clientY; frame.schedule(); },
      onEnd: () => { frame.flush(); try { if (composerManual) localStorage.setItem("hmd_composer_h", String(composerManual)); else localStorage.removeItem("hmd_composer_h"); } catch { /* storage blocked */ } composerMemory.setHeight(S.threadId, composerManual); autosizeComposer(); },
    });
  });
  grip.addEventListener("mousedown", (e) => e.stopPropagation());
  grip.addEventListener("dblclick", () => { composerManual = null; try { localStorage.removeItem("hmd_composer_h"); } catch { /* storage blocked */ } composerMemory.setHeight(S.threadId, null); autosizeComposer(); });
  requestAnimationFrame(autosizeComposer);
  if (typeof ResizeObserver === "function") {
    let lastWrapW = 0;
    new ResizeObserver(() => {
      const w = Math.round($("#composerWrap")?.clientWidth || 0);
      if (w && w !== lastWrapW) {
        lastWrapW = w;
        autosizeComposer();
        renderGhost();
      }
    }).observe($("#composerWrap"));
  }
}
composer.addEventListener("keydown", (e) => {
  const open = !$("#slashPop").hidden;
  if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) { slashSel = (slashSel + (e.key === "ArrowDown" ? 1 : -1) + slashItems.length) % slashItems.length; renderSlash(); e.preventDefault(); return; }
  if (open && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey))) {
    acceptSlash();
    e.preventDefault();
    return;
  }
  if (open && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); $("#slashPop").hidden = true; renderGhost(); return; } // v1.2.31: never also cancels a reopened choice card
  // v1.2.19: Tab accepts the ghost next-prompt suggestion, Escape dismisses it (only while it is shown)
  if (!open && !$("#composerGhost").hidden) {
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) { if (acceptGhost()) { e.preventDefault(); return; } }
    if (e.key === "Escape" && dismissGhost()) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
  }
  // v1.2.15: Enter sends (queues while the thread is busy); Alt+Enter sends right away (stops a running Queen / Direct
  // reply, or starts her turn now while only bees work). AltGr typing never reaches here as Alt+Enter.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send({ now: e.altKey && !e.ctrlKey }); }
});
$("#slashPop").addEventListener("mousedown", (e) => {
  const it = e.target.closest(".slash-item");
  if (it) {
    e.preventDefault();
    acceptSlash(Number(it.dataset.i));
  }
});
composer.addEventListener("blur", () => setTimeout(() => {
  if (document.activeElement !== composer) $("#slashPop").hidden = true;
}, 120));
$("#btnSend").onclick = (e) => send({ now: e.altKey });
// ---- One-shot Fix grammar action (right-click context menu or Keybinds shortcut; never auto-runs, never sends)
let grammarAbort = null;
let grammarTip = "Fix grammar (Alt+Shift+G)";
function setGrammarTip(shortcut) {
  grammarTip = shortcut ? `Fix grammar (${prettyShortcut(shortcut)})` : "Fix grammar";
}
function setGrammarBusy(busy) {
  if (composer) composer.dataset.grammarBusy = busy ? "1" : "0";
}
function cancelGrammarFix() {
  if (!grammarAbort) return false;
  const ac = grammarAbort;
  grammarAbort = null;
  ac.abort();
  setGrammarBusy(false);
  return true;
}
async function triggerGrammarFix() {
  if (grammarAbort) {
    cancelGrammarFix();
    toast("Grammar fix cancelled", { ms: 1600 });
    return;
  }
  const fullText = composer.value;
  const selStart = composer.selectionStart ?? fullText.length;
  const selEnd = composer.selectionEnd ?? fullText.length;
  const hasSelection = selEnd > selStart;
  const targetText = hasSelection ? fullText.slice(selStart, selEnd) : fullText;
  if (!targetText.trim()) {
    toast("Nothing to fix", { ms: 1600 });
    return;
  }
  const ac = new AbortController();
  grammarAbort = ac;
  setGrammarBusy(true);
  try {
    const res = await api("/api/grammar/fix", { text: targetText }, { signal: ac.signal });
    if (ac.signal.aborted || grammarAbort !== ac) return;
    grammarAbort = null;
    setGrammarBusy(false);
    if (composer.value !== fullText) {
      toast("Text changed while waiting — grammar fix discarded", { ms: 2600 });
      return;
    }
    if (!res?.changed || res.text === targetText) {
      toast("No changes needed", { ms: 2000 });
      return;
    }
    const start = hasSelection ? selStart : 0;
    const end = hasSelection ? selEnd : fullText.length;
    const caretAfter = hasSelection
      ? start + res.text.length
      : (selEnd >= fullText.length ? res.text.length : Math.min(res.text.length, selEnd));
    spellCtl.applyExternalFix({
      start,
      end,
      replacement: res.text,
      caretAfter,
      restoreCaret: selEnd,
      label: hasSelection ? "Selection grammar fixed" : "Grammar fixed",
      showHint: true,
    });
  } catch (err) {
    if (ac.signal.aborted || err?.name === "AbortError") return;
    if (grammarAbort === ac) {
      grammarAbort = null;
      setGrammarBusy(false);
    }
    toast(err?.message || "Could not fix grammar", { error: true, ms: 3400 });
  }
}
// v1.2.34: Fix grammar lives in the composer right-click menu + Alt+Shift+G; the chat box slot now holds #btnDictate.
// ---- v1.2.15 chat-box Stop: shown next to Send while the open thread is busy (Queen thinking, Direct reply running,
// or its bees queued / buzzing). One click stops them all, skips the review and holds this thread's queued messages.
function threadIsBusy(tid) {
  if (!tid) return false;
  if (S.busy.has(tid) || S.thinking.has(tid)) return true;
  return (S.st?.workers || []).some((w) => w.threadId === tid && ["queued", "starting", "working"].includes(w.status));
}
// v2.10.3 (HST-13): setThreadBusy() is the only code that changes S.busy. "Busy" counts at once. "Idle" waits a moment, because
// the next queued message often starts right away, and a finished card must not flash in between.
// Events, clicks and answers of the server get rising numbers from one counter (a request takes its number when it is sent),
// so an answer that was overtaken by something newer never changes a chat's state.
const BUSY_SETTLE_MS = 60;
const busyOff = new Map(); // thread id -> timer that will mark it idle
const busySeen = new Map(); // thread id -> number of the newest fact about its turn (live event, own click, loaded queue)
const thinkSeen = new Map(); // thread id -> number of the newest change of its thinking indicator
let busyFloor = 0; // number of the newest state snapshot in use: it speaks for every thread
let busySeq = 0;
const isNewestTurnFact = (tid, since) => since >= Math.max(busyFloor, busySeen.get(tid) || 0);
function redrawBusy(tid) {
  if (tid === S.threadId) {
    renderChat();
    renderQueue();
  } else renderChatPanes();
  renderStopButton();
  renderProtocol();
}
/** since = number of the request this comes from (0 = happens now); now = idle at once (Stop, a failed Regenerate); redraw false = the caller draws. */
function setThreadBusy(tid, busy, { since = 0, now = false, redraw = true } = {}) {
  busySeen.set(tid, since || ++busySeq);
  const settle = () => {
    busyOff.delete(tid);
    S.busy.delete(tid);
    redrawBusy(tid);
  };
  if (busy || now) {
    clearTimeout(busyOff.get(tid));
    busyOff.delete(tid);
  }
  if (busy) {
    const wasBusy = S.busy.has(tid);
    S.busy.add(tid);
    if (!wasBusy && redraw) redrawBusy(tid);
  } else if (now) settle();
  else if (S.busy.has(tid) && !busyOff.has(tid)) busyOff.set(tid, setTimeout(settle, BUSY_SETTLE_MS));
}
/**
 * A state snapshot is right about every thread without a newer fact (page reload in mid-turn, a lost end event). It ends a
 * stuck thinking indicator too, also when S.busy is already clear. Draws nothing itself: refreshState() draws right after.
 */
function syncBusyFrom(ids, since) {
  if (!Array.isArray(ids)) return;
  for (const tid of ids) if (isNewestTurnFact(tid, since)) setThreadBusy(tid, true, { since, redraw: false });
  for (const tid of new Set([...S.busy, ...S.thinking.keys()])) {
    if (ids.includes(tid) || !isNewestTurnFact(tid, since)) continue;
    if (S.thinking.has(tid) && (thinkSeen.get(tid) || 0) <= since) clearThinking(tid);
    setThreadBusy(tid, false, { since });
  }
  busyFloor = Math.max(busyFloor, since);
}
function renderStopButton() {
  const b = $("#btnStop");
  if (!b) return;
  const on = threadIsBusy(S.threadId);
  if (b.hidden === on) b.hidden = !on;
  const tip = on ? "Queue this message (Enter) · Alt+Enter sends it right away" : "Send (Enter)";
  $("#btnSend").dataset.tip = (S.queue.get(S.threadId) || []).length ? `${tip} · Alt+Enter on an empty box sends the oldest queued message now` : tip;
  syncTrayBusy();
}
/** v1.2.26 audit R2: one plain sentence for what a paused queue is waiting for (server queuePausedBy). */
function queueWaitText(pausedBy) {
  if (pausedBy === "choice") return "your queued messages wait until you answer or dismiss Queen Bee's question (or click Send now)";
  if (pausedBy === "permission")
    return "your queued messages wait until you allow or deny the request (or click Send now)";
  if (pausedBy === "plan") return "your queued messages wait until you approve or reject the plan";
  if (pausedBy === "update") return "your queued messages wait for the update restart, then send automatically";
  return "your queued messages wait until you click Send now or send a new message";
}
async function stopThread(tid = S.threadId) {
  const b = $("#btnStop");
  if (!tid || b.disabled) return;
  b.disabled = true;
  b.classList.add("stopping");
  try {
    const r = await api(`/api/threads/${encodeURIComponent(tid)}/stop`, {});
    clearThinking(tid);
    setThreadBusy(tid, false, { now: true });
    if (r?.held) S.held.add(tid);
    if (r?.pausedBy) S.pausedBy.set(tid, r.pausedBy); else S.pausedBy.delete(tid);
    toast(r?.held ? `Stopped — ${queueWaitText(r.pausedBy)}` : "Stopped", { ms: 2600 });
  } catch (e) { toast(e.message || "Stop failed", { error: true }); }
  finally {
    b.disabled = false;
    b.classList.remove("stopping");
    await refreshState();
    loadQueue(tid);
  }
}
$("#btnStop").onclick = () => stopThread();
// ==== Attachments — picked, pasted or dropped files ====
/**
 * v2.4 Wave C3: Add files inside the desktop shell uses the native path-returning picker (videos / audio are linked
 * straight from disk). A real picker failure is shown as an error toast - never a silent fall back into #fileInput, which
 * cannot link videos and used to print a confusing "drop it into the window" message. Cancel (no paths) does nothing.
 */
async function pickLocalFilesInto(list, onRender, focus) {
  let paths;
  try { paths = await shellInvoke("win_pick_files", { title: "Attach files or photos" }); }
  catch (err) {
    const msg = String(err?.message || err || "").trim();
    toast(`Could not open the file picker${msg ? `: ${msg}` : ""}`, { error: true, ms: 5200 });
    return false;
  }
  if (!Array.isArray(paths) || !paths.length) return false; // user cancelled
  try {
    await attachLocalPathsTo(list, paths, onRender);
    focus?.();
    return true;
  }
  catch (err) {
    toast(err?.message || "Could not attach those files", { error: true });
    return false;
  }
}
function attach(file) {
  if (S.attachments.length >= 6) {
    toast("Attach up to six files or folders per message", { error: true });
    return;
  }
  S.attachments.push(file);
  renderAttachments();
}
const composerMenu = createComposerMenu({ $, api, S, settings, project: activeProject, thread: currentThread,
  applyExtensions, attach,
  pickFiles: IN_SHELL ? () => pickLocalFilesInto(S.attachments, renderAttachments, () => composer.focus()) : null,
  toast, shortName, onRelayChange: () => renderHandoff(),
  openSketch: () => setTab("sketch"),
  openSlash() {
    browseCommands = true;
    slashSel = 0;
    composer.focus();
    renderSlash();
  },
  async setPermission(mode) {
    if (!S.threadId) {
      const t = await api("/api/threads", { projectId: currentProjectId() || undefined, title: "New chat" }); // v2.3 CTX-02
      S.threadId = t.id;
      localStorage.setItem("hmd_thread", t.id);
    }
    await api(`/api/threads/${S.threadId}/permission`, { mode });
    await refreshState();
  },
  // v1.2.6: pin a Direct model on this thread (null = 👑 Queen Bee / Hive mode); a new chat gets its thread first.
  async setDirectModel(directModel) {
    if (!S.threadId) {
      const t = await api("/api/threads", { projectId: currentProjectId() || undefined, title: "New chat" }); // v2.3 CTX-02
      S.threadId = t.id; S.newChatReady = false; localStorage.setItem("hmd_thread", t.id);
    }
    await apiPatch(`/api/threads/${encodeURIComponent(S.threadId)}`, { directModel });
    await refreshState();
    toast(directModel ? `Pinned ${currentThread()?.directModel?.label || "model"} on this thread` : "👑 Queen Bee (Hive Mode) is back on this thread", { ms: 1600 });
  },
});
/** One shared attachment pipeline for the main chat, split-pane mini composer, edit-and-resend and bee steering.
 *  Images up to 25 MB are accepted and auto-shrunk off the main thread when above the model-safe target (3 MB / 2000 px). */
async function attachFilesTo(targetList, files, onRender, { pasted = false, imagesOnly = false } = {}) {
  const list = [...(files || [])];
  if (list.length > 6 - targetList.length) toast("Attach up to six files per message", { error: true });
  const slots = list.slice(0, Math.max(0, 6 - targetList.length));
  for (const [i, f] of slots.entries()) {
    const isImg = SUPPORTED_IMAGE_MIMES.has(f.type);
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[f.type] || "png";
    // clipboard images arrive as a generic "image.png": give each a distinct, readable name
    const name = pasted && isImg && (!f.name || /^image\.\w+$/i.test(f.name)) ? `pasted-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}${i ? `-${i + 1}` : ""}.${ext}` : f.name;
    if (isImg) {
      if (f.size > MAX_IMAGE_INPUT_BYTES) { toast(`${name} is larger than 25 MB`, { error: true }); continue; }
      const entry = {
        id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        name,
        busy: true,
        failed: false,
        pending: null,
      };
      const job = prepareImageAttachment(f, { name }).then(
        (res) => {
          const idx = targetList.indexOf(entry);
          if (idx < 0) return { ok: true, removed: true }; // user removed the chip while shrinking
          targetList[idx] = { ...res, id: entry.id, busy: false, failed: false };
          onRender();
          return { ok: true };
        },
        (err) => {
          entry.busy = false;
          entry.failed = true;
          const idx = targetList.indexOf(entry);
          if (idx >= 0) targetList.splice(idx, 1);
          onRender();
          toast(err?.message || `Could not read ${name}`, { error: true });
          return { ok: false, error: err };
        },
      );
      entry.pending = job;
      targetList.push(entry);
      onRender();
      continue;
    }
    if (imagesOnly) {
      toast(`${name} is not a supported image (PNG, JPEG, GIF or WebP)`, { error: true });
      continue;
    }
    if (/^image\//.test(f.type || "")) {
      toast(`${name} is not a supported image (PNG, JPEG, GIF or WebP)`, { error: true });
      continue;
    }
    if (/^(?:video|audio)\//.test(f.type || "")) {
      // v2.4 Wave C3: a plain browser tab cannot read a local path - say so honestly
      toast(IN_SHELL
        ? `${name}: use Add files (or drop it into the Hivemind Desktop window) so it is linked directly from disk`
        : `${name}: Video and audio files need the Hivemind Desktop app so they can be linked directly from disk.`, { error: true, ms: 5200 });
      continue;
    }
    if (f.size > 256 * 1024) {
      toast("Text attachments must be under 256 KB", { error: true });
      continue;
    }
    const content = await f.text();
    if (content.includes("\u0000")) {
      toast("Choose a text file or supported image", { error: true });
      continue;
    }
    if (targetList.length >= 6) {
      toast("Attach up to six files per message", { error: true });
      break;
    }
    targetList.push({ name, text: `Attached file: ${name}\n${content}\nEnd of attached file: ${name}` });
    onRender();
  }
}
/** Wait for any in-flight image shrink jobs in `list`. Returns false if any failed (caller keeps the draft). */
async function waitPendingAttachments(list) {
  const jobs = (list || []).filter((a) => a?.busy && a.pending).map((a) => a.pending);
  if (!jobs.length) return true;
  const results = await Promise.all(jobs);
  return results.every((r) => r?.ok !== false);
}
async function attachFiles(files, { pasted = false } = {}) {
  await attachFilesTo(S.attachments, files, renderAttachments, { pasted });
}
/** v1.3.17: Attach real local disk paths from Windows Explorer drag-drop or native file picker.
 *  Small images attach visually; videos/audio/PDFs/large files/folders attach instantly as local path reference chips (zero upload, no 25 MB limit). */
async function attachLocalPathsTo(targetList, rawPaths, onRender) {
  const paths = (Array.isArray(rawPaths) ? rawPaths : []).map((p) => String(p || "").trim()).filter(Boolean);
  if (!paths.length) return;
  const free = Math.max(0, 6 - targetList.length);
  if (!free) {
    toast("Attach up to six files or folders per message", { error: true });
    return;
  }
  if (paths.length > free) toast("Attach up to six files or folders per message", { error: true });
  let res;
  try {
    res = await api("/api/attachments/resolve-paths", { paths: paths.slice(0, free) });
  } catch (err) {
    toast(err?.message || "Could not read dropped file path", { error: true });
    return;
  }
  const items = Array.isArray(res?.items) ? res.items : [];
  const imageFiles = [];
  for (const it of items) {
    if (targetList.length + imageFiles.length >= 6) break;
    if (it.kind === "image" && it.dataUrl) {
      const m = /^data:([^;]+);base64,(.+)$/.exec(it.dataUrl);
      if (m) {
        const bin = atob(m[2]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        imageFiles.push(new File([bytes], it.name, { type: m[1] || "image/png" }));
        continue;
      }
    }
    if (it.kind === "folder_ref") {
      const tag = `[context: ${it.path}]`;
      targetList.push({
        id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        name: it.name,
        text: tag,
        localRef: { kind: "folder_ref", name: it.name, path: it.path, category: "folder", size: 0 },
      });
      continue;
    }
    if (it.kind === "file_ref") {
      targetList.push({
        id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        name: it.name,
        text: "",
        localRef: { kind: "file_ref", name: it.name, path: it.path, category: it.category || "file", size: Number(it.size) || 0 },
      });
      continue;
    }
    if (it.kind === "text") {
      targetList.push({
        id: `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        name: it.name,
        text: `Attached file: ${it.path}\n${it.content}\nEnd of attached file: ${it.path}`,
      });
    }
  }
  onRender();
  if (imageFiles.length) await attachFilesTo(targetList, imageFiles, onRender);
}
// v1.3.17/v1.3.19: Listen to native file drag-drop events (both our window-targeted `hmd-file-drop` AND Tauri v2's `tauri://drag-*`).
if (IN_SHELL && typeof shellIpc?.transformCallback === "function") {
  let activeDropEl = null;
  let lastDropKey = "";
  let lastDropAt = 0;
  const clearNativeDrop = () => {
    if (activeDropEl) {
      activeDropEl.classList.remove("drop-on");
      activeDropEl = null;
    }
  };
  const dropZoneAt = (x, y, sf) => {
    const scale = (Number(sf) > 0 ? Number(sf) : (window.devicePixelRatio || 1)) * (cssZoom(document.documentElement) || 1);
    const lx = Number(x) / scale;
    const ly = Number(y) / scale;
    const hit = Number.isFinite(lx) && Number.isFinite(ly) ? document.elementFromPoint(lx, ly) : null;
    const pane = hit?.closest?.(".chat-pane");
    if (pane && pane._dropTarget) return { el: pane, target: pane._dropTarget };
    const chat = $("#view-chat");
    if (chat && !chat.hidden) {
      if (!hit || !hit.closest?.("#view-browser, .modal, .set-modal")) {
        return { el: chat, target: { list: S.attachments, onRender: renderAttachments, focus: () => composer.focus() } };
      }
    }
    return null;
  };
  const myWinLabel = window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label || "";
  const handleNativeDrop = (kind, { paths = [], x = 0, y = 0, scaleFactor = 0, label = "" } = {}) => {
    if (label && myWinLabel && label !== myWinLabel) return;
    if (kind === "leave") {
      clearNativeDrop();
      return;
    }
    const z = dropZoneAt(x, y, scaleFactor);
    if (kind === "enter" || kind === "over") {
      if (activeDropEl && activeDropEl !== z?.el) activeDropEl.classList.remove("drop-on");
      activeDropEl = z?.el || null;
      if (activeDropEl) activeDropEl.classList.add("drop-on");
      return;
    }
    if (kind === "drop") {
      clearNativeDrop();
      const list = Array.isArray(paths) ? paths.map((s) => String(s || "").trim()).filter(Boolean) : [];
      if (!list.length || !z?.target) return;
      const key = list.join("\0");
      const now = Date.now();
      // The shell can report one drop through two events, so the same files within this short time count once.
      if (key === lastDropKey && now - lastDropAt < 400) return;
      lastDropKey = key;
      lastDropAt = now;
      attachLocalPathsTo(z.target.list, list, z.target.onRender).then(() => z.target.focus?.());
    }
  };
  shellInvoke("plugin:event|listen", {
    event: "hmd-file-drop",
    target: { kind: "Any" },
    handler: shellIpc.transformCallback((ev) => {
      const p = ev?.payload;
      if (p && typeof p === "object") handleNativeDrop(p.kind, p);
    }),
  }).catch(() => {});
  for (const [evName, kind] of [["tauri://drag-enter", "enter"], ["tauri://drag-over", "over"], ["tauri://drag-drop", "drop"], ["tauri://drag-leave", "leave"]]) {
    shellInvoke("plugin:event|listen", {
      event: evName,
      target: myWinLabel ? { kind: "WebviewWindow", label: myWinLabel } : { kind: "Any" },
      handler: shellIpc.transformCallback((ev) => {
        const p = ev?.payload || {};
        handleNativeDrop(kind, { paths: p.paths, x: p.position?.x, y: p.position?.y });
      }),
    }).catch(() => {});
  }
}
// v1.2.5 Ctrl+V: an image on the clipboard is attached right away (plain text pastes normally)
composer.addEventListener("paste", (e) => {
  const imgs = filesFromTransfer(e.clipboardData).filter((f) => /^image\//.test(f.type || ""));
  if (!imgs.length) return;
  e.preventDefault();
  attachFiles(imgs, { pasted: true });
});
// v1.2.5 drag & drop image / text files anywhere on the Chat pane (subtle drop border while dragging)
{
  const zone = $("#view-chat");
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  let depth = 0;
  const off = () => {
    depth = 0;
    zone.classList.remove("drop-on");
  };
  zone.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; zone.classList.add("drop-on"); });
  zone.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    zone.classList.add("drop-on");
  });
  zone.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) zone.classList.remove("drop-on");
  });
  zone.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    off();
    const files = filesFromTransfer(e.dataTransfer);
    if (files.length) {
      attachFiles(files);
      composer.focus();
    }
  });
  window.addEventListener("dragend", off);
  window.addEventListener("drop", off);
}
// v1.3.29 click-anywhere-to-focus: a plain click on empty / non-interactive Chat space puts the caret in the chat box
// (preventScroll, draft untouched); controls, selections, drags, right / modifier clicks and open menus are left alone.
installChatPaneFocus({
  pane: $("#view-chat"), composer,
  isBlocked: () => settings.isOpen || ctxMenu.isOpen || quickSearch.isOpen || quickTour.isOpen,
});
$("#fileInput").onchange = async (e) => {
  await attachFiles(e.target.files);
  e.target.value = "";
};
// ==== Waiting messages, attachment chips and the batch preview ====
// ---- v1.2.5 queued messages while Queen Bee is busy (chips above the composer: Send now / steer, Cancel ×)
function renderQueue() {
  const row = $("#queueRow");
  if (!row) return;
  const items = S.threadId ? S.queue.get(S.threadId) || [] : [];
  const msgs = S.threadId ? (S.st?.messages?.[S.threadId] || []) : [];
  const pendingQ = !isChoiceReadOnly(currentThread()) ? pendingChoiceCard(msgs) : null;
  const pendingP = !pendingQ ? (msgs.find((m) => m?.meta?.permission?.status === "pending") || null) : null;
  // Pending choice cards dock right above the chat box (#choiceDock), so #queueRow only shows queued items or pending permissions.
  row.hidden = !items.length && !pendingP;
  const waitHtml = pendingP
    ? `<span class="choice-wait" role="note">🔒 Waiting for your approval${items.length ? ` (${items.length} queued paused)` : ""} <button type="button" class="choice-jump" data-jump-perm="${esc(pendingP.id)}">Jump to card</button></span>`
    : "";
  // v1.2.26 audit R2: a plan waiting for approval also pauses the queue - say so (before: chips just sat there)
  const planWait = items.length && !pendingQ && !pendingP && S.pausedBy.get(S.threadId) === "plan";
  const choiceWait = items.length && pendingQ;
  row.innerHTML = waitHtml + queueChipsHtml(items) + (choiceWait
    ? `<span class="queue-held" role="note">Queued messages wait until you answer or dismiss the question below.</span>`
    : planWait
      ? `<span class="queue-held" role="note">Queued messages wait until you approve or reject the plan.</span>`
      : items.length && !pendingQ && !pendingP && S.held.has(S.threadId) && !threadIsBusy(S.threadId) ? `<span class="queue-held" role="note">Stopped — queued messages wait. Click <b>Send now</b> on one, or send a new message.</span>` : "");
  renderStopButton();
}
async function loadQueue(threadId = S.threadId) {
  if (!threadId) {
    renderQueue();
    return;
  }
  const since = ++busySeq;
  try {
    const r = await api(`/api/threads/${encodeURIComponent(threadId)}/queue`);
    S.queue.set(threadId, r.items || []);
    if (isNewestTurnFact(threadId, since)) setThreadBusy(threadId, r.busy, { since }); // never older than a snapshot or event already in use
    if (r.held) S.held.add(threadId); else S.held.delete(threadId);
    if (r.pausedBy) S.pausedBy.set(threadId, r.pausedBy); else S.pausedBy.delete(threadId);
  } catch { /* thread gone */ }
  if (threadId === S.threadId) renderQueue();
}
/** The chip's Send now (and Alt+Enter on an empty chat box): send one queued message of a thread right away. */
async function sendQueuedNow(tid, qid) {
  try {
    const r = await api(`/api/threads/${encodeURIComponent(tid)}/queue/${encodeURIComponent(qid)}/send-now`, {});
    // v1.2.26 audit R2: say what it actually waits for (was always "the plan", even when nothing was waiting on a plan)
    chatNotice(r.mode === "idle" ? (r.dispatched ? "Sending your queued message now" : r.waitingOn === "plan" ? "Sending your queued message as soon as the plan is resolved" : `Not sent yet — ${queueWaitText(r.waitingOn)}`) : sentNowToast(r), 2200);
  } catch (err) { toast(err.message, { error: true }); }
  loadQueue(tid);
}
// v2.4.1 Watch Agent pill: one click shows the Browser on that exact live background agent tab.
$("#watchAgentRow").addEventListener("click", (e) => { const b = e.target.closest("[data-watch-agent]"); if (b) watchAgentTab(b.dataset.watchAgent); });
$("#queueRow").addEventListener("click", async (e) => {
  const jump = e.target.closest("[data-jump-choice]");
  if (jump) {
    const card = $(`#chatList [data-choice-card="${CSS.escape(jump.dataset.jumpChoice)}"]`);
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      card.classList.add("choice-pulse");
      setTimeout(() => card.classList.remove("choice-pulse"), 1100);
    }
    return;
  }
  const jumpPerm = e.target.closest("[data-jump-perm]");
  if (jumpPerm) {
    const btn = $(`#chatList [data-perm-msg="${CSS.escape(jumpPerm.dataset.jumpPerm)}"]`);
    const card = btn?.closest?.(".perm-card");
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      card.classList.add("choice-pulse");
      setTimeout(() => card.classList.remove("choice-pulse"), 1100);
    }
    return;
  }
  const send = e.target.closest("[data-qsend]");
  const x = e.target.closest("[data-qcancel]");
  if (!send && !x || !S.threadId) return;
  const tid = S.threadId;
  const qid = (send || x).dataset[send ? "qsend" : "qcancel"];
  (send || x).disabled = true;
  if (send) {
    await sendQueuedNow(tid, qid);
    return;
  }
  try { await api(`/api/threads/${encodeURIComponent(tid)}/queue/${encodeURIComponent(qid)}/cancel`, {}); } catch (err) { toast(err.message, { error: true }); }
  loadQueue(tid);
});

function localRefIcon(cat) {
  if (cat === "video") return "🎬";
  if (cat === "audio") return "🎵";
  if (cat === "pdf") return "📄";
  if (cat === "folder") return "📁";
  if (cat === "image") return "🖼";
  return "📎";
}
function chipHtml(a, i) {
  if (a.annotationTarget != null) return annotationChipHtml(a, i);
  if (a.localRef) {
    const r = a.localRef;
    const ico = localRefIcon(r.category);
    const note = r.size > 0 ? `${formatBytes(r.size)} · local link` : (r.kind === "folder_ref" ? "folder link" : "local link");
    return `<span class="chip chip-ref" data-local-ref="1" data-tip="${esc(r.path)}"><span class="chip-ico" aria-hidden="true">${ico}</span><span>${esc(r.name)}</span><span class="chip-note">${esc(note)}</span><button type="button" data-i="${i}" aria-label="Remove">×</button></span>`;
  }
  const tip = attachmentChipTip(a);
  if (a.busy) {
    return `<span class="chip chip-busy" data-busy="1" data-tip="${esc(tip)}"><span class="chip-spin" aria-hidden="true"></span><span>${esc(a.name)}</span><span class="chip-note">Shrinking…</span><button type="button" data-i="${i}" aria-label="Remove">×</button></span>`;
  }
  const shrinkBadge = a.shrunk && a.origBytes && a.bytes
    ? `<span class="chip-note chip-shrunk" data-tip="${esc(tip)}">${esc(formatBytes(a.origBytes))} → ${esc(formatBytes(a.bytes))}</span>`
    : "";
  return `<span class="chip${a.shrunk ? " shrunk" : ""}"${a.shrunk ? ` data-shrunk="1" data-tip="${esc(tip)}"` : ""}>${a.dataUrl ? `<button type="button" class="chip-thumb" data-view="${i}" aria-label="View ${esc(a.name)} full size" data-tip="${esc(tip)}"><img src="${esc(a.dataUrl)}" alt="${esc(a.name)}"></button>` : ""}<span>${esc(a.name)}</span>${shrinkBadge}<button type="button" data-i="${i}" aria-label="Remove">×</button></span>`;
}
function renderAttachmentRow(row, list) {
  if (!row) return;
  row.hidden = !list.length;
  row.innerHTML = list.map((a, i) => chipHtml(a, i)).join("");
}
function renderAttachments() {
  renderAttachmentRow($("#attachRow"), S.attachments);
  queueDraftSave();
}
/** v1.2.18 Wave 3: a queued annotation - thumbnail + pencil badge ("2 comments · sketch"); a click re-opens the editor. */
function annotationChipHtml(a, i) {
  const tip = `${a.name} · click to keep editing in the Side Panel`;
  return `<span class="chip anno-chip" data-anno-chip="${i}"><button type="button" class="chip-thumb anno-thumb" data-anno-open="${i}" aria-label="Edit annotations on ${esc(a.name)}" data-tip="${esc(tip)}">${a.dataUrl ? `<img src="${esc(a.dataUrl)}" alt="${esc(a.name)}">` : ""}</button>`
    + `<button type="button" class="anno-badge" data-anno-open="${i}" data-tip="${esc(tip)}"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13l1-3.5L11 2.5l2.5 2.5L6.5 12z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg><span class="anno-sum">${esc(a.annotationSummary || "sketch")}</span></button>`
    + `<button data-i="${i}" aria-label="Remove annotation">×</button></span>`;
}
$("#attachRow").addEventListener("click", (e) => {
  const ao = e.target.closest("button[data-anno-open]"); // v1.2.18 Wave 3: queued annotation -> back into the Side Panel
  if (ao) {
    const a = S.attachments[Number(ao.dataset.annoOpen)];
    if (a?.annotationTarget != null) annotateInSidePanel(a.annotationTarget);
    return;
  }
  const v = e.target.closest("button[data-view]"); // v1.2.15: composer thumbnail -> full-window lightbox
  if (v) {
    const a = S.attachments[Number(v.dataset.view)];
    if (a?.dataUrl) openLightbox(a.dataUrl, v);
    return;
  }
  const b = e.target.closest("button[data-i]");
  if (b) {
    const [gone] = S.attachments.splice(Number(b.dataset.i), 1);
    renderAttachments();
    dropAnnotationDraft(gone?.annotationTarget);
  }
});
/** v1.2.34: send / queue feedback sits in the pill above the chat box (a toast only when the chat is not on screen). */
function chatNotice(text, ms = 2000) {
  if (!dock.isVisible("chat") || !chatScroll.clientHeight) {
    toast(text, { ms });
    return;
  }
  S.statusSet = true;
  chatPills.status(text, { ms });
}
/** v1.2.15: toast after an Alt+Enter / Send now that interrupted a busy thread. */
function sentNowToast(r) {
  return r?.mode === "queen" ? `Stopped the current reply — sending your message now${r.stopped ? "" : " (it waits for the reply to stop)"}` : "Sending now — the bees keep working";
}
/** v1.2.18 Wave 3: the wire shape of composer attachments (annotation drafts send only their flattened PNG). */
const outgoingAttachments = (list) => list.filter((a) => a.dataUrl).map((a) => ({ name: a.name, dataUrl: a.dataUrl }));
const outgoingLocalFiles = (list) => list.filter((a) => a.localRef).map((a) => a.localRef);
/** v1.2.18 Wave 3: after a successful send, queued annotation drafts are done; an open Side Panel on them starts fresh. */
function clearSentAnnotations(sent) {
  for (const a of sent) if (a.annotationTarget != null) dropAnnotationDraft(a.annotationTarget);
}
// ---- v2.4 Wave C1: /batch Preview card (in-flow above the chat box). Nothing is dispatched until Run Batch.
let batchPreviewText = null;
function closeBatchPreview() {
  const box = $("#batchCard");
  if (box && !box.hidden) {
    box.hidden = true;
    box.innerHTML = "";
  }
  batchPreviewText = null;
}
async function openBatchPreview(text) {
  const box = $("#batchCard");
  if (!box) return;
  batchPreviewText = text;
  box.hidden = false;
  box.innerHTML = `<div class="batch-card"><div class="bc-head"><b>/batch preview</b><span>Planning…</span></div></div>`;
  try {
    const r = await api("/api/v2/batch/preview", { text });
    if (batchPreviewText !== text) return; // the user moved on while it planned
    box.innerHTML = batchPreviewCardHtml(r, esc);
    box.querySelector("[data-batch-run]")?.focus();
  } catch (e) {
    if (batchPreviewText !== text) return;
    box.innerHTML = batchPreviewCardHtml(null, esc, { error: `${e.message}. Use /batch <task using {{target}}> :: target1, target2` });
  }
}
$("#batchCard")?.addEventListener("click", (e) => {
  if (e.target.closest("[data-batch-cancel]")) { closeBatchPreview(); composer.focus(); return; }
  if (e.target.closest("[data-batch-run]")) {
    const text = batchPreviewText;
    if (!text) return;
    const typed = [composer.value.trim(), ...S.attachments.map(a => a.text || a.annotationNotes)].filter(Boolean).join("\n\n");
    if (typed !== text) {
      toast("The chat box changed since the preview — previewing again", { ms: 2200 });
      send();
      return;
    }
    send({ batchApproved: text });
  }
});
$("#batchCard")?.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.stopPropagation();
    closeBatchPreview();
    composer.focus();
  }
});
composer.addEventListener("input", () => {
  if (batchPreviewText !== null && !isBatchCommand(composer.value)) closeBatchPreview();
});

// ==== Sending — one at a time, and always to the chat the text was typed in (CTX-01) ====
// v1.2.18: in-flight guard - a second Enter while the server checks capabilities / fetches YouTube context is ignored.
S.sending = false;
async function send(opts = {}) {
  if (S.sending) return;
  const fromNew = !S.threadId;
  S.sending = true;
  S.statusSet = false;
  if (composer.value.trim() || S.attachments.length) chatPills.status("Sending message…", { busy: true });
  try { await sendInner(opts); } finally { S.sending = false; settleDraftSwitch(); if (!S.statusSet) chatPills.status(""); if (fromNew && S.threadId && !S.drafts.has("")) composerMemory.forget(""); saveDraftNow(); }
}
async function sendInner({ now = false, batchApproved = null } = {}) {
  // v2.1.7: sending while dictating ends the dictation first (its last words land in the chat box and are sent), so no
  // late recognizer result can write the sent text back into the emptied chat box. If the user switched threads while
  // dictation was finishing, abort rather than posting into the wrong chat.
  const origThreadId = S.threadId;
  if (voice.dictating) {
    await voice.stopDictate();
    if (S.threadId !== origThreadId) return;
  }
  spellCtl.flushBeforeSend();
  if (!await waitPendingAttachments(S.attachments)) return;
  if (S.threadId !== origThreadId) { // v2.4.5: a null origin (empty New chat / project) is checked too
    toast("Send cancelled — chat changed while uploading attachments", { ms: 2600 });
    return; // v2.2.1 (CTX-01): thread changed while attachments were uploading
  }
  const sentDraft = composer.value; // v1.2.26 audit R4: what this send consumed (text typed meanwhile is kept)
  const text = [composer.value.trim(), ...S.attachments.map(a => a.text || a.annotationNotes)].filter(Boolean).join("\n\n")
    || (S.attachments.some((a) => a.localRef) ? "See linked local file(s)." : S.attachments.length ? "See attached images." : "");
  if (!text) {
    // v1.2.24: Alt+Enter on an empty chat box sends the open thread's OLDEST queued message now (the chip's Send now)
    const oldest = now && S.threadId ? (S.queue.get(S.threadId) || [])[0] : null;
    if (oldest) await sendQueuedNow(S.threadId, oldest.id);
    return;
  }
  // v1.2.19: the open thread's old next-prompt suggestion is spent once the user sends anything (the server clears it too)
  {
    const t = currentThread();
    if (t?.nextSuggestion) {
      S.ghostDismissed = `${t.id}\u0000${String(t.nextSuggestion).trim()}`;
      t.nextSuggestion = null;
    }
  }
  // v1.2.2 Direct Bee Steering: the message goes to the selected queued / buzzing bee, not to a thread.
  const steer = composerMenu.relay.steer;
  if (steer) {
    try {
      const sentAtt = [...S.attachments];
      const { path: steerPath, body } = steerRequest(steer, text, outgoingAttachments(sentAtt));
      const r = await api(steerPath, body);
      composer.value = composerAfterSend(sentDraft); S.attachments = S.attachments.filter((a) => !sentAtt.includes(a)); renderAttachments(); clearSentAnnotations(sentAtt); composer.dispatchEvent(new Event("input")); autosizeComposer();
      toast(r.mode === "append" ? `Added to ${steer.name}'s brief` : r.mode === "interrupt" ? `Interrupting ${steer.name} — relaunching with your note` : `Follow-up queued for ${steer.name}`, { ms: 2200 });
      await refreshState();
    } catch (e) { toast(e.message, { error: true }); }
    return;
  }
  // v2.4 Wave C1: `/batch …` first shows the inline Batch Preview card; only its Run Batch button sends (batchApproved)
  const batchOk = typeof batchApproved === "string" && batchApproved === text;
  if (isBatchCommand(text) && !batchOk && !composerMenu.relay.draft) { await openBatchPreview(text); return; }
  closeBatchPreview();
  try {
    if (!S.threadId) {
      const t = await api("/api/threads", { projectId: S.st?.activeProjectId || undefined, title: text.replace(/^(\/[a-z]+\s+)+/i, "").slice(0, 60) || "New chat" });
      if (S.threadId !== origThreadId) { // v2.4.5 (CTX-01): switched chats while the new chat was being created
        apiDelete(`/api/threads/${encodeURIComponent(t.id)}`).catch(() => {}); // the empty thread this send just made
        toast("Send cancelled — chat changed while the new chat was being created", { ms: 2600 });
        return;
      }
      S.threadId = t.id; S.newChatReady = false; localStorage.setItem("hmd_thread", t.id);
    }
    const sentAtt = [...S.attachments]; // snapshot: files added while the request / picker is open stay queued
    const localFiles = outgoingLocalFiles(sentAtt);
    const payload = { text, ...composerMenu.flags, ...(composerMenu.relay.draft ? { draftToNotes: true } : {}), ...(batchOk ? { batchApproved: true } : {}), ...(now ? { now: true } : {}), attachments: outgoingAttachments(sentAtt), ...(localFiles.length ? { localFiles } : {}) };
    const sendThreadId = S.threadId; // v2.4.2 (M9): pinned BEFORE the await — the picker / afterSent never follow a thread switch
    const sendComposerText = composer.value;
    const sent = await api(`/api/threads/${sendThreadId}/message`, payload);
    // v1.2.18 Wave 4: several models fit this message -> nothing was sent yet; ask with the inline choice card
    if (sent?.needsChoice) { openCapPicker({ threadId: sendThreadId, payload, choice: sent.choice, composerText: sendComposerText, attachments: sentAtt }); return; }
    // v2.4.5: the box still belongs to the sending thread when the user switched mid-send (that switch is deferred), so
    // the sent text leaves it; keepComposer only when the box really holds another thread's text now
    await afterSent(sent, sentAtt, { sentDraft, threadId: sendThreadId, keepComposer: composerOwner() !== sendThreadId });
  } catch (e) { toast(e.message, { error: true }); }
}
/** v1.2.26 audit R4: the composer text after a send resolved. Unchanged -> cleared. The user kept typing after Enter
 *  (or pressed Enter again while the first send was still in flight, which the S.sending guard ignores) -> only the
 *  sent prefix goes, the new text stays. Anything else (edited / replaced meanwhile) is left exactly as it is. Before,
 *  the composer was always wiped, silently losing whatever was typed during the request. */
function composerAfterSend(sentDraft) { return draftAfterSend(composer.value, sentDraft); }
/** v2.4.5: pure core of composerAfterSend() (also used for a parked draft). */
function draftAfterSend(now, sentDraft) {
  if (sentDraft == null || now === sentDraft) return "";
  if (sentDraft && now.startsWith(sentDraft)) return now.slice(sentDraft.length).replace(/^\s+/, "");
  return now;
}
/** After a message was accepted: toasts, clear the composer + its attachments, refresh and scroll. */
async function afterSent(sent, sentAtt, { keepComposer = false, sentDraft = null, threadId = S.threadId } = {}) {
  // v2.2.1: clear visible warning badge/notice when manual routing overrides a SAVE or capped model (no extra click).
  if (sent?.routed?.saveOverride)
    toast(`⚠ Manual override — running on ${sent.routed.providerLabel || sent.routed.providerId || "SAVE model"} (SAVE / capped)`, { ms: 3400 });
  if (sent?.now && sent.mode !== "idle") {
    chatNotice(sentNowToast(sent));
    loadQueue(threadId);
  }
  // v1.2.5: Queen busy on this thread -> the message waits in its queue (chip above the composer)
  if (sent?.queued) { const dm = currentThread()?.directModel; chatNotice(`${sent.routed ? sent.routed.providerLabel : dm ? dm.label || "This model" : "Queen Bee"} is busy — message queued (#${sent.position})`); loadQueue(threadId); }
  if (!keepComposer) {
    composer.value = composerAfterSend(sentDraft);
    composerMenu.reset();
    composer.dispatchEvent(new Event("input"));
  }
  S.attachments = S.attachments.filter((a) => !sentAtt.includes(a));
  renderAttachments();
  clearSentAnnotations(sentAtt);
  $("#slashPop").hidden = true;
  autosizeComposer();
  await refreshState();
  openForkedThread(sent, { ownerThreadId: threadId }); // v2.4.5: only THIS main-composer send may hand the box to its fork
  scrollChat(true);
}
/** v1.2.30 auto-fork on reply: the server copied the imported chat into a new native Hivemind thread and sent the
 *  message there ({ forkedFromImported, threadId }) -> switch the main view to that thread (the imported chat stays a
 *  read-only live mirror). Call after refreshState so the new thread is known. Returns true when it switched. */
function openForkedThread(sent, { ownerThreadId = null } = {}) {
  if (!sent?.forkedFromImported || !sent.threadId || sent.threadId === S.threadId) return false;
  if (!S.st?.threads?.some((x) => x.id === sent.threadId)) return false;
  // v2.4.5: the box moves to the fork ONLY when the main-composer send that forked owns it (ownerThreadId); a split-pane
  // / edit / hand-off fork never takes over text typed for another chat
  const boxMoves = ownerThreadId != null && S.sending && composerOwner() === ownerThreadId;
  openThread(sent.threadId);
  setTab("chat");
  if (boxMoves && S.draftOwner === ownerThreadId)
    S.draftOwner = sent.threadId; // the fork continues this chat, so the box (text typed meanwhile) moves with it
  toast("Forked into a new Hivemind chat — the imported chat stays untouched", { ms: 2200 });
  return true;
}

// ---- v1.2.18 Wave 4 Smart Capability Routing: inline "which model?" card above the composer
// The server answered { needsChoice, choice } and saved nothing. A click re-sends the exact same message (text + flags +
// attachments) with capabilityChoice; "Just use normal chat" re-sends with { bypass: true }; Cancel / Esc closes the
// card and leaves (or puts back) the typed text in the composer.
S.capPick = null;
function openCapPicker(p) {
  S.capPick = { ...p, busy: false };
  const row = $("#capPick");
  row.innerHTML = capabilityPickerHtml(p.choice);
  row.hidden = false;
  requestAnimationFrame(() => row.querySelector(".cap-opt")?.focus({ preventScroll: true }));
}
function closeCapPicker({ restore = false } = {}) {
  const p = S.capPick;
  S.capPick = null;
  const row = $("#capPick");
  row.hidden = true;
  row.innerHTML = "";
  if (restore && p) {
    // v2.4.5 (CTX-01): restore only into the picker's own thread - the box when it owns it, else its parked draft
    if (composerOwner() !== p.threadId) { restoreCapPickDraft(p); return; }
    if (!composer.value.trim()) { composer.value = p.composerText || ""; composer.dispatchEvent(new Event("input")); autosizeComposer(); }
    composer.focus();
  }
}
/** v2.4.5: the picker's message goes back into ITS thread's parked draft (never the open thread's box). */
function restoreCapPickDraft(p) {
  const d = S.drafts.get(p.threadId);
  if (d && (String(d.text || "").trim() || d.attachments?.length)) return; // still parked there
  const text = String(p.composerText || "");
  const attachments = [...(p.attachments || [])];
  if (!text.trim() && !attachments.length) return;
  S.drafts.set(p.threadId, { text, attachments });
  composerMemory.save(p.threadId, S.drafts.get(p.threadId));
}
/** v2.4.5: once the picker's message was sent, its text + attachments leave that thread's PARKED draft (text typed
 *  after it stays), so it can never be re-sent by accident; another thread's box is never touched. */
function clearCapPickParked(p) {
  const d = S.drafts.get(p.threadId);
  if (!d) return;
  const text = draftAfterSend(String(d.text ?? ""), p.composerText ?? null);
  const attachments = (d.attachments || []).filter((a) => !(p.attachments || []).includes(a));
  if (text.trim() || attachments.length) S.drafts.set(p.threadId, { text, attachments });
  else S.drafts.delete(p.threadId);
  composerMemory.save(p.threadId, S.drafts.get(p.threadId) || null);
}
async function resolveCapPicker(capabilityChoice) {
  const p = S.capPick;
  if (!p || p.busy) return;
  // v2.4.2 (M9): the answer goes ONLY to the chat the message was typed in (p.threadId, pinned before every await);
  // a gone chat aborts with a notice instead of silently posting into whatever thread is focused now.
  const target = capPickTarget(p, { currentThreadId: S.threadId, threads: S.st?.threads || null });
  if (!target.ok) {
    closeCapPicker({ restore: !target.switched });
    toast("Send cancelled — the chat this message belonged to is gone", { error: true, ms: 3000 });
    return;
  }
  const origThreadId = target.threadId;
  p.busy = true;
  $("#capPick").querySelectorAll("button").forEach((b) => { b.disabled = true; });
  try {
    const sent = await api(`/api/threads/${origThreadId}/message`, { ...p.payload, capabilityChoice });
    closeCapPicker();
    const ownsBox = composerOwner() === origThreadId; // v2.4.5: the box may hold another thread's text by now
    if (!ownsBox) clearCapPickParked(p);
    const sameText = ownsBox && composer.value.trim() === String(p.composerText || "").trim();
    await afterSent(sent, p.attachments, { threadId: origThreadId, keepComposer: p.keepComposer || !sameText });
  } catch (e) {
    p.busy = false;
    $("#capPick").querySelectorAll("button").forEach((b) => { b.disabled = false; });
    toast(e.message, { error: true });
  }
}
$("#capPick").addEventListener("click", (e) => {
  const p = S.capPick;
  if (!p) return;
  const opt = e.target.closest("[data-cap-opt]");
  if (opt) {
    const remember = !p.choice.saveOverridePrompt && Boolean($("#capPick").querySelector("[data-cap-remember]")?.checked);
    resolveCapPicker({ capability: p.choice.capability, optionId: opt.dataset.capOpt, remember });
  } else if (e.target.closest("[data-cap-bypass]")) resolveCapPicker({ bypass: true });
  else if (e.target.closest("[data-cap-cancel]")) closeCapPicker({ restore: true });
});
// Esc anywhere (composer included) cancels an open card first - before other Escape handlers run
window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !S.capPick || e.defaultPrevented) return;
  e.preventDefault(); e.stopImmediatePropagation();
  closeCapPicker({ restore: true });
}, true);

// ---- v1.2.2 Draft-to-notes.md relay: "Hand off notes.md to Queen" pill above the composer
const HANDOFF_TEXT = "Review notes.md and propose the next wave for planned.md";
S.notes = null;
/** v2.3 CTX-02: notes.md of the OPEN chat's project (currentProjectId()) - a standalone / imported chat or a New Chat with
 *  no project clears the banner at once, and a late reply for a project we already left is dropped. */
async function loadNotes() {
  const pid = currentProjectId();
  S.notesProject = pid || null;
  if (!pid) {
    S.notes = null;
    renderHandoff();
    return;
  }
  let notes = null;
  try { notes = await api(`/api/notes?projectId=${encodeURIComponent(pid)}`); } catch { notes = null; }
  // A late answer for the project the user just left must not show up in the new one (CTX-02).
  if (currentProjectId() !== pid) return; // switched chats / projects while waiting
  S.notes = notes;
  renderHandoff();
}
function renderHandoff() {
  const bar = $("#handoffBar");
  if (!bar) return;
  const pending = S.notes?.pending || 0;
  const show = Boolean(S.notes?.exists) && (pending > 0 || composerMenu.relay.draft);
  bar.hidden = !show;
  if (show) bar.innerHTML = `<button type="button" class="handoff-pill" data-handoff data-tip="Switch back to Queen Bee and send notes.md for review">👑 Hand off notes.md to Queen${pending ? ` <span class="handoff-n">${pending}</span>` : ""}</button>`;
}
$("#handoffBar").addEventListener("click", async (e) => {
  if (!e.target.closest("[data-handoff]")) return;
  composerMenu.setDraft(false);
  composerMenu.clearSteer();
  const lead = splitLead(composer.value);
  composer.value = joinLead({ ...lead, prov: null }).trim();
  composer.dispatchEvent(new Event("input"));
  try {
    if (!S.threadId) { const t = await api("/api/threads", { projectId: currentProjectId() || undefined, title: "notes.md hand-off" }); /* v2.3 CTX-02 */ S.threadId = t.id; localStorage.setItem("hmd_thread", t.id); }
    const sent = await api(`/api/threads/${S.threadId}/message`, { text: HANDOFF_TEXT, handoffNotes: true });
    toast("notes.md handed off to Queen Bee", { ms: 2000 });
    await refreshState(); openForkedThread(sent); await loadNotes(); scrollChat(true);
  } catch (err) { toast(err.message, { error: true }); }
});

// ---- v1.2.2 Context Window Meter pill + popover (inside the composer controls)
const contextWidget = createContextWidget({ pill: $("#btnContext"), pop: $("#contextPop"), api, getThreadId: () => S.threadId, toast: (t, o) => toast(t, o) });

// ==== Sound, voice and the AI head ====
// ---- v2.2.0 Single-Audio-Source Auto-Pause coordinator (Browser tabs + Read Aloud + Voice replies)
S.audioFocus = createAudioFocus({
  enabled: true,
  pauseTab: (id) => browserPanel.pauseTabMedia(id),
  resumeTab: (id) => browserPanel.resumeTabMedia(id),
  stopSpeech: (kind) => {
    if (kind === "read_aloud") S.voice?.stopReadAloud();
    else if (kind === "voice") S.voice?.stopSpeaking();
  },
  isTabEligible: (id) => browserPanel.isTabAudioEligible(id),
});

// ---- Voice agent: Hold-to-talk strip + top-bar mic (OpenAI Realtime or the free local fallback)
async function ensureVoiceThread() {
  if (S.threadId) return S.threadId;
  const origin = S.threadId || null;
  const t = await api("/api/threads", { projectId: currentProjectId() || undefined, title: "New chat" });
  // The user opened another chat while this one was being made, so the empty new chat is removed again.
  if ((S.threadId || null) !== origin) {
    api(`/api/threads/${t.id}`, undefined, "DELETE").catch(() => {});
    return null;
  }
  enterThreadDraft(t.id);
  S.threadId = t.id;
  S.newChatReady = false;
  localStorage.setItem("hmd_thread", t.id);
  refreshState();
  return t.id;
}
const voice = createVoice({
  getState: () => S.st || {},
  getActiveThreadId: () => S.threadId || null,
  ensureThread: ensureVoiceThread,
  isBlocked: () => isVoicePttBlocked({
    chatVisible: dock.isVisible("chat"),
    modalOpen: settings.isOpen || !$("#modalBack").hidden || Boolean(document.querySelector(".modal-overlay")),
    lightboxOpen: !$("#lightbox").hidden,
    quickSearchOpen: quickSearch.isOpen,
    dialogOpen: Boolean(document.querySelector("dialog[open]")),
    menuOpen: ctxMenu.isOpen,
    activePaneId: document.activeElement?.closest?.(".dock-pane")?.dataset?.active || null,
  }),
  openSettings: () => settings.open("voice"), onActivity: () => refreshSoon(),
  onSpeechState: (kind, playing) => {
    if (playing) S.audioFocus?.onSpeechStart(kind);
    else S.audioFocus?.onSpeechEnd(kind);
  },
  onReadAloudChange: (id, phase) => syncReadAloudButtons(id, phase),
  composer,
});
S.voice = voice;
S.autoReadLastTid = null;
S.autoReadSeen = new Set();
function checkAutoReadAloud() {
  const tid = S.threadId || null;
  const msgs = tid && Array.isArray(S.st?.messages?.[tid]) ? S.st.messages[tid] : [];
  // Opening a chat only remembers what is already there, so old replies are never read out.
  if (tid !== S.autoReadLastTid) {
    S.autoReadLastTid = tid;
    S.autoReadSeen = new Set(msgs.map((m) => String(m?.id || "")).filter(Boolean));
    return;
  }
  let newest = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && (m.role === "queen" || (m.role === "worker" && m.meta?.direct === true))) {
      newest = m;
      break;
    }
  }
  const id = String(newest?.id || "");
  if (!id || S.autoReadSeen.has(id)) return;
  for (const m of msgs) {
    const mid = String(m?.id || "");
    if (mid) S.autoReadSeen.add(mid);
  }
  const fresh = !Number(newest?.at) || (Date.now() - Number(newest.at) < 20_000);
  if (fresh && S.st?.settings?.voice?.autoReadAloud === true && !S.voice?.open && !S.voice?.dictating && newest?.text) {
    S.voice?.readAloud(id, msgText(newest));
  }
}
$("#btnVoice").onclick = () => voice.toggle();

// ------------------------------------------------------------------ v2.0.0 Phase 5B: honeycomb AI head behind the chat
// Lives on S (no TDZ: refreshState can run before this line). Off by default; 2D = one image, 3D = WebGL2 in-page canvas.
try {
  S.aiHead = createAiHeadBackdrop($("#view-chat"), {
    get hardwareAcceleration() { return S.st?.settings?.hardwareAcceleration !== false; },
  });
} catch (e) {
  S.aiHead = null;
  console.warn("[ai-head]", e);
}
S.aiHeadTick = 0;
S.aiHeadAudioRaf = 0;
S.aiHeadToolAt = 0;
S.aiHeadToolThread = null; // v2.4 Wave C3: last live tool call in a thread -> "reading" + tool pulse
S.aiHeadLastTid = null;
S.aiHeadLastMsgId = "";
S.aiHeadLastMsgLen = 0;
/** Trigger a natural lip-sync burst in both 2D and 3D modes whenever a new Queen/bee reply arrives in the open thread. */
function checkAiHeadIncomingReply(head) {
  const tid = S.threadId || null;
  const msgs = tid && Array.isArray(S.st?.messages?.[tid]) ? S.st.messages[tid] : [];
  let last = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role !== "user" && m.role !== "system") {
      last = m;
      break;
    }
  }
  const id = String(last?.id || "");
  const len = String(last?.text || "").length;
  if (tid !== S.aiHeadLastTid) {
    // Switching threads or initial boot: baseline silently without talking over old history
    S.aiHeadLastTid = tid;
    S.aiHeadLastMsgId = id;
    S.aiHeadLastMsgLen = len;
    return;
  }
  if (!id) return;
  if (id !== S.aiHeadLastMsgId) {
    S.aiHeadLastMsgId = id;
    S.aiHeadLastMsgLen = len;
    head.speakFor?.(Math.min(6500, Math.max(1800, 1400 + len * 26)));
  } else if (len > S.aiHeadLastMsgLen) {
    const added = len - S.aiHeadLastMsgLen;
    S.aiHeadLastMsgLen = len;
    head.speakFor?.(Math.min(4500, Math.max(1400, 1000 + added * 24)));
  }
}
/** v2.4 Wave C3: the open thread waits on the user - plan approval, question card, permission card or a quota pause. */
function aiHeadWaiting(tid) {
  if (!tid) return false;
  const th = (S.st?.threads || []).find((t) => t?.id === tid);
  if (th?.pendingApproval) return true;
  if (S.st?.quotaPaused && Object.prototype.hasOwnProperty.call(S.st.quotaPaused, tid)) return true;
  const msgs = Array.isArray(S.st?.messages?.[tid]) ? S.st.messages[tid] : [];
  if (pendingChoiceCard(msgs)) return true;
  for (let i = msgs.length - 1, n = 0; i >= 0 && n < 60; i--, n++)
    if (msgs[i]?.meta?.permission?.status === "pending") return true;
  return false;
}
/** Queen / bee / voice activity of the open thread -> head state (speaking > listening > waiting > reading > thinking > working > idle). */
function aiHeadActivity() {
  const tid = S.threadId;
  return resolveHeadState({
    voiceState: voice.state, readAloudPhase: voice.readingPhase,
    waiting: aiHeadWaiting(tid),
    busy: Boolean(tid && S.busy.has(tid)),
    beeWorking: Boolean(tid && (S.st?.workers || []).some((w) => w.threadId === tid && w.status === "working" && w.role !== "queen")),
    lastToolAt: tid && S.aiHeadToolThread === tid ? S.aiHeadToolAt : 0,
    now: Date.now(), readingHoldMs: HEAD_READING_HOLD_MS,
  });
}
/**
 * v2.4 Wave C3: per-frame lip-sync feed while speaking - the head follows voice.getOutputLevel() (the real AnalyserNode
 * level, or the Windows voice's word-boundary envelope) and the loop ends once speech stopped and the level decayed to 0.
 */
function runAiHeadAudioLoop(head) {
  if (S.aiHeadAudioRaf) return;
  const frame = () => {
    S.aiHeadAudioRaf = 0;
    if (S.aiHead !== head || document.hidden) { head.setAudio(0); return; }
    const level = voice.getOutputLevel();
    head.setAudio(level);
    if (aiHeadActivity() === "speaking" || level > 0) S.aiHeadAudioRaf = requestAnimationFrame(frame);
  };
  S.aiHeadAudioRaf = requestAnimationFrame(frame);
}
/**
 * v2.2.2 "Model Sync": the provider whose color the head wears for the open thread — the newest buzzing bee, else the
 * thread's pinned model, else the Queen Bee seat (newest Queen run in this thread, then anywhere, then Fable).
 */
function aiHeadModelProvider() {
  const tid = S.threadId;
  const workers = Array.isArray(S.st?.workers) ? S.st.workers.filter((w) => w && typeof w.providerId === "string" && w.providerId) : [];
  const newest = (list) => list.reduce((a, w) => (!a || (Number(w.startedAt) || 0) >= (Number(a.startedAt) || 0) ? w : a), null);
  const mine = tid ? workers.filter((w) => w.threadId === tid) : [];
  const bee = newest(mine.filter((w) => w.status === "working" && w.role !== "queen"));
  if (bee) return bee.providerId;
  const pinned = tid ? (S.st?.threads || []).find((t) => t?.id === tid)?.directModel?.providerId : null;
  if (typeof pinned === "string" && pinned) return pinned;
  const queen = newest(mine.filter((w) => w.role === "queen")) || newest(workers.filter((w) => w.role === "queen"));
  return queen?.providerId || "fable";
}
/** Push the active provider's color (single provider table + the user's Appearance overrides) into the head. */
function syncAiHeadModelColor(head) {
  if (aiHeadSettings().aiHeadPalette !== "modelSync") return;
  const hex = providerColor(aiHeadModelProvider());
  head.setModelColor?.(/^#[0-9a-f]{6}$/i.test(String(hex)) ? hex : "");
}
/** The eight persisted AI head settings (v2.0.0 Phase 5C), with safe defaults. */
function aiHeadSettings() {
  const set = S.st?.settings || {};
  const amt = Number(set.aiHeadGlowIntensity);
  return {
    aiHeadMode: set.aiHeadMode || "off",
    aiHeadPalette: set.aiHeadPalette || "obsidianGold",
    aiHeadMaterial: set.aiHeadMaterial || "brushedMetal",
    aiHeadPrimaryColor: typeof set.aiHeadPrimaryColor === "string" ? set.aiHeadPrimaryColor : "",
    aiHeadSecondaryColor: typeof set.aiHeadSecondaryColor === "string" ? set.aiHeadSecondaryColor : "",
    aiHeadDotColor: typeof set.aiHeadDotColor === "string" ? set.aiHeadDotColor : "",
    aiHeadGlowColor: typeof set.aiHeadGlowColor === "string" ? set.aiHeadGlowColor : "",
    aiHeadGlowIntensity: Number.isFinite(amt) ? amt : 80,
    aiHeadBreathingWave: set.aiHeadBreathingWave !== false,
  };
}
function syncAiHead() {
  const head = S.aiHead;
  if (!head) return;
  try {
    const set = aiHeadSettings();
    // setConfig only switches mode when it changed, so a periodic sync never re-runs a 3D start that fell back to 2D
    const mode = head.setConfig({
      mode: set.aiHeadMode, palette: set.aiHeadPalette, material: set.aiHeadMaterial,
      primaryColor: set.aiHeadPrimaryColor, secondaryColor: set.aiHeadSecondaryColor,
      dotColor: set.aiHeadDotColor, glowColor: set.aiHeadGlowColor,
      glowIntensity: glowPercentToIntensity(set.aiHeadGlowIntensity), breathingWave: set.aiHeadBreathingWave,
    });
    if (mode === "off") {
      if (S.aiHeadTick) {
        clearInterval(S.aiHeadTick);
        S.aiHeadTick = 0;
      }
      return;
    }
    syncAiHeadModelColor(head); // state refresh / thread switch / pinned-model change
    checkAiHeadIncomingReply(head);
    const tick = () => {
      if (document.hidden) return;
      syncAiHeadModelColor(head); // a bee starting or finishing re-colors within 300 ms (no-op when unchanged)
      const st = aiHeadActivity();
      head.setState(st);
      if (st === "speaking") runAiHeadAudioLoop(head); // real live output level, never a hardcoded constant
      else if (!S.aiHeadAudioRaf) head.setAudio(voice.getOutputLevel()); // decays smoothly to 0 when silent
    };
    tick();
    if (!S.aiHeadTick) S.aiHeadTick = setInterval(tick, 300); // cheap Set / array check, only while the head is on
  } catch (e) { console.warn("[ai-head]", e); }
}
// Options › v2.0 Tools reads the live values from here and announces saves, so the chat updates without closing Options.
Object.defineProperty(window, "hmdAiHeadSettings", { configurable: true, get: () => aiHeadSettings() });
// v2.4 Wave C1: Options › Saved Workflows "Open chat" -> the run's thread (refresh first: the run may have created it)
window.addEventListener("hmd-open-thread", async (e) => {
  const id = e?.detail?.threadId;
  if (typeof id !== "string" || !id) return;
  if (!S.st?.threads?.some((t) => t.id === id)) { try { await refreshState(); } catch { /* shown below */ } }
  if (!S.st?.threads?.some((t) => t.id === id)) {
    toast("That chat no longer exists", { error: true });
    return;
  }
  openThread(id);
  setTab("chat");
});
window.addEventListener("hmd-ai-head-change", (e) => {
  const d = e?.detail || {};
  if (S.st?.settings) {
    for (const k of ["aiHeadMode", "aiHeadPalette", "aiHeadMaterial", "aiHeadPrimaryColor", "aiHeadSecondaryColor", "aiHeadDotColor", "aiHeadGlowColor"])
      if (typeof d[k] === "string") S.st.settings[k] = d[k];
    if (typeof d.aiHeadGlowIntensity === "number" && Number.isFinite(d.aiHeadGlowIntensity))
      S.st.settings.aiHeadGlowIntensity = d.aiHeadGlowIntensity;
    if (typeof d.aiHeadBreathingWave === "boolean") S.st.settings.aiHeadBreathingWave = d.aiHeadBreathingWave;
  }
  syncAiHead();
});
syncAiHead();

// ==== Git and diffs — status, changed files and bee worktrees ====
// ------------------------------------------------------------------ git + diffs
async function loadGit() {
  const pid = currentProjectId();
  if (!pid) { S.git = null; renderGit(); return; }
  try {
    const res = await api(`/api/git/status?projectId=${encodeURIComponent(pid)}`);
    if (currentProjectId() !== pid) return;
    S.git = res;
  } catch { if (currentProjectId() === pid) S.git = null; }
  renderGit();
}
function renderGit() {
  const g = S.git;
  $("#gitText").textContent = g && !g.noGit ? `${g.branch || "detached"} · ${g.count}` : "no git";
  $("#gitInd").dataset.tip = g && !g.noGit ? `Git: ${g.branch || "detached"} · ${g.count} change${g.count === 1 ? "" : "s"} — click to refresh` : "No git repository for this project"; // v1.3.0: sits in the Diffs header
  $("#diffBadge").hidden = !g?.count;
  $("#diffBadge").textContent = g?.count > 99 ? "99+" : String(g?.count || 0);
  $("#gitActBranch").textContent = g && !g.noGit && g.branch ? g.branch : "";
  for (const id of ["gitActCommit", "gitActPush", "gitActOpenPr"]) $(`#${id}`).disabled = !g || Boolean(g.noGit);
}
$("#gitInd").onclick = () => loadDiffs();

// v1.2.5 Wave 3: Diffs view modes (Uncommitted / This Turn / Branch vs Main) plus two drill-down sources:
// a bee's isolated worktree ("worktree") and one turn's checkpoint ("checkpoint", from a chat pill).
const DIFF_MODES = ["uncommitted", "turn", "branch"];
let diffFile = null;
let diffMode = DIFF_MODES.includes(localStorage.getItem("hmd_diff_mode")) ? localStorage.getItem("hmd_diff_mode") : "uncommitted";
let diffSource = null; // null | { kind: "worktree", workerId, projectId, branch } | { kind: "checkpoint", threadId, cid }
let diffData = { diff: "", files: [] };
const enc = encodeURIComponent;
/** Split a unified diff into per-file chunks: Map(path -> text). */
function splitDiff(text) {
  const out = new Map();
  for (const chunk of String(text || "").split(/^(?=diff --git )/m)) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    if (m) out.set(m[2], (out.get(m[2]) || "") + chunk);
  }
  return out;
}
function diffUrl() {
  const pid = currentProjectId() || "";
  if (diffSource?.kind === "worktree") return `/api/projects/${enc(diffSource.projectId || pid)}/worktrees/${enc(diffSource.workerId)}/diff`;
  if (diffSource?.kind === "checkpoint")
    return `/api/threads/${enc(diffSource.threadId)}/checkpoints/${enc(diffSource.cid)}/diff`;
  const q = new URLSearchParams({ mode: diffMode });
  if (diffMode === "uncommitted" && $("#diffStaged").checked) q.set("staged", "1");
  if (diffMode === "turn" && S.threadId) q.set("threadId", S.threadId);
  return `/api/projects/${enc(pid)}/diff?${q}`;
}
function diffHeadHtml(g) {
  const n = (diffData.files || []).length;
  const back = `<button type="button" class="btn ghost sm diff-back" data-diff-back data-tip="Back to the ${esc(diffMode)} view">✕</button>`;
  if (diffSource?.kind === "worktree")
    return `<span class="diff-src">⎇ <b>${esc(diffSource.branch || `hmd/${diffSource.workerId}`)}</b> · ${n} file${n === 1 ? "" : "s"}</span>${back}`;
  if (diffSource?.kind === "checkpoint")
    return `<span class="diff-src">Turn diff · ${n} file${n === 1 ? "" : "s"}${diffData.checkpoint?.revertedAt ? " · undone" : ""}</span>${back}`;
  if (diffMode === "branch")
    return diffData.base ? `<b style="color:var(--text)">${esc(diffData.branch || g.branch || "HEAD")}</b> vs ${esc(diffData.base)} · ${n} file${n === 1 ? "" : "s"}` : esc(diffData.error || "No base branch (main / master) found");
  if (diffMode === "turn")
    return diffData.checkpoint ? `Latest turn · ${n} file${n === 1 ? "" : "s"}${diffData.checkpoint.revertedAt ? " · undone" : ""}` : "No turn changed files yet";
  return ""; // v1.3.0: branch + count are in the pill
}
async function loadDiffs() {
  await loadGit();
  const g = S.git;
  $$("#diffMode [data-mode]").forEach((b) => b.classList.toggle("on", !diffSource && b.dataset.mode === diffMode));
  $("#diffStaged").disabled = Boolean(diffSource) || diffMode !== "uncommitted";
  const pid = currentProjectId();
  if (!pid || !g || g.noGit) {
    diffData = { diff: "", files: [] };
    $("#diffBranch").innerHTML = pid ? "No git repository for this project" : "No project selected for this chat";
    $("#diffFileList").innerHTML = "";
    $("#diffPre").innerHTML = `<span class="muted">${pid ? "Diffs, checkpoints and Git Actions need a git project." : "This standalone chat is not linked to a project folder."}</span>`;
    $("#diffWorktrees").hidden = true;
    return;
  }
  try { diffData = await api(diffUrl()); } catch (e) { diffData = { diff: "", files: [], error: e.message }; }
  $("#diffBranch").innerHTML = diffHeadHtml(g);
  const files = diffData.files || [];
  if (diffFile && !files.some((f) => f.path === diffFile)) diffFile = null;
  const statusByPath = new Map((S.git?.changes || []).map((x) => [x.path, String(x.status || "")]));
  const canStageAct = !diffSource && diffMode === "uncommitted";
  const showingStaged = canStageAct && $("#diffStaged").checked;
  $("#diffFileList").innerHTML = files.map((c) => {
    const rawSt = statusByPath.get(c.path) || "";
    const isStaged = showingStaged || (rawSt.length >= 2 && rawSt[0] !== " " && rawSt[0] !== "?");
    const acts = canStageAct
      ? `<span class="df-acts"><button type="button" class="df-btn${isStaged ? " staged" : ""}" data-df-act="${isStaged ? "unstage" : "stage"}" data-df-path="${esc(c.path)}" aria-label="${isStaged ? "Unstage" : "Stage"} ${esc(c.path)}" data-tip="${isStaged ? "Unstage file" : "Stage file"}">${isStaged ? "−" : "+"}</button><button type="button" class="df-btn revert" data-df-act="revert" data-df-path="${esc(c.path)}" aria-label="Revert ${esc(c.path)}" data-tip="Discard changes to this file">↩</button></span>`
      : "";
    return `<li data-path="${esc(c.path)}" class="${c.path === diffFile ? "on" : ""}" title="${esc(c.path)}"><span class="st st-${esc(c.status === "?" ? "U" : c.status)}">${esc(c.status === "?" ? "U" : c.status)}</span><span class="df-name">${esc(c.path)}</span>${acts}</li>`;
  }).join("")
    || `<li class="muted">${diffSource || diffMode !== "uncommitted" ? "No changed files" : "Working tree clean"}</li>`;
  showDiff(diffFile);
  loadWorktrees();
}
async function diffFileAction(action, filePath) {
  const pid = currentProjectId();
  if (!pid || !filePath) return;
  if (action === "revert") {
    const ok = await confirmBox({
      title: "Discard changes?",
      text: `Discard unstaged changes to "${filePath}"? This cannot be undone.`,
      ok: "Discard",
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const body = action === "revert" ? { projectId: pid, paths: [filePath], confirm: true } : { projectId: pid, paths: [filePath] };
    await api(`/api/git/${action}`, body);
    toast(action === "stage" ? `Staged ${filePath}` : action === "unstage" ? `Unstaged ${filePath}` : `Reverted ${filePath}`, { ms: 1600 });
    await loadDiffs();
  } catch (e) { toast(e.message || `Git ${action} failed`, { error: true }); }
}
function showDiff(file) {
  diffFile = file;
  $$("#diffFileList li").forEach((li) => li.classList.toggle("on", li.dataset.path === file));
  const text = file ? (splitDiff(diffData.diff).get(file) ?? "") : String(diffData.diff || "");
  if (diffData.error && !text) {
    $("#diffPre").innerHTML = `<span class="muted">${esc(diffData.error)}</span>`;
    return;
  }
  $("#diffPre").innerHTML = text.trim()
    ? text.split("\n").slice(0, 5000).map((l) => diffLineHtml(l)).join("") + (diffData.truncated ? `<span class="dl meta">… diff truncated</span>` : "")
    : `<span class="muted">${file ? "No diff for this file (binary or unchanged)." : "No changes."}</span>`;
  refreshDiffComments($("#view-diffs")); // v2.0.0 Int 4A: re-anchor inline review comments
}
$("#diffFileList").addEventListener("click", (e) => {
  const actBtn = e.target.closest("[data-df-act]");
  if (actBtn) {
    e.stopPropagation();
    diffFileAction(actBtn.dataset.dfAct, actBtn.dataset.dfPath);
    return;
  }
  const li = e.target.closest("li[data-path]");
  if (li) showDiff(li.dataset.path === diffFile ? null : li.dataset.path);
});
$("#diffRefresh").onclick = () => loadDiffs();
try { attachDiffComments($("#view-diffs"), { storage: globalThis.localStorage || null, persistKey: "hmd_diff_comments", getScope: () => currentProjectId() || "global", getFile: () => diffFile, // v2.0.0 Int 4A + v2.2.1 CTX-02 project scoping
  onSend: (prompt) => {
    const c = $("#composer");
    c.value = c.value.trim() ? `${c.value}\n\n${prompt}` : prompt;
    setTab("chat");
    autosizeComposer();
    c.focus();
  } }); } catch (e) { console.warn("[v2] diff comments", e); }
$("#diffStaged").onchange = () => loadDiffs();
$("#diffMode").addEventListener("click", (e) => {
  const b = e.target.closest("[data-mode]");
  if (!b) return;
  diffMode = b.dataset.mode;
  diffSource = null;
  diffFile = null;
  try { localStorage.setItem("hmd_diff_mode", diffMode); } catch { /* storage blocked */ }
  loadDiffs();
});
$("#diffBranch").addEventListener("click", (e) => {
  if (e.target.closest("[data-diff-back]")) {
    diffSource = null;
    diffFile = null;
    loadDiffs();
  }
});

// ---- v1.2.5 Wave 3: bee worktrees list (Diffs panel) + shared View Diff / Merge / Discard actions
// v2.4 Wave C1: + per-worktree dev-server Preview / Open / Stop (the worktree's own allowlisted npm dev|start|preview|serve
// script on a free loopback port, opened in the built-in Browser) with a live port / status badge.
let wtRows = [];
const wtPreviews = new Map(); // preview id -> { status, url, port, reason }
const previewIdOf = (workerId) => `wt-${workerId}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 64);
function wtPreviewControls(w) {
  const p = wtPreviews.get(previewIdOf(w.workerId));
  const wid = esc(w.workerId);
  if (p?.status === "ready" && p.url) return `<span class="dw-prev ok" data-tip="Dev server running on this port">● :${esc(p.port)}</span><button type="button" class="bz-wt-btn" data-wt-open="${wid}">Open</button><button type="button" class="bz-wt-btn bad" data-wt-stop="${wid}">Stop</button>`;
  if (p?.status === "starting")
    return `<span class="dw-prev">starting…</span><button type="button" class="bz-wt-btn bad" data-wt-stop="${wid}">Stop</button>`;
  return `<button type="button" class="bz-wt-btn" data-wt-preview="${wid}" data-tip="Start this worktree's dev server (npm run dev / start / preview / serve) and open it in the Browser">Preview</button>`;
}
function renderWorktreeRows() {
  const box = $("#diffWorktrees");
  const list = wtRows;
  box.hidden = !list.length;
  box.innerHTML = list.length ? `<div class="dw-h">⎇ Bee worktrees (${list.length})</div>${list.map((w) => `<div class="dw-row${diffSource?.workerId === w.workerId ? " on" : ""}" title="${esc(w.worker?.task || w.path)}">
    <span class="dw-name">${esc(w.branch)}</span><span class="dw-st">${esc(w.worker?.status || "")}</span>
    <span class="dw-acts">${wtPreviewControls(w)}<button type="button" class="bz-wt-btn" data-wt-diff="${esc(w.workerId)}">Diff</button>${w.worker?.status === "working" ? `<span class="dw-busy" data-tip="Merge / Discard unlock when this bee finishes">working…</span>` : `<button type="button" class="bz-wt-btn go" data-wt-merge="${esc(w.workerId)}">Merge</button><button type="button" class="bz-wt-btn bad" data-wt-discard="${esc(w.workerId)}">Discard</button>`}</span></div>`).join("")}` : "";
}
async function loadWorktrees() {
  const box = $("#diffWorktrees");
  const pid = currentProjectId();
  if (!pid || !S.git || S.git.noGit) {
    box.hidden = true;
    wtRows = [];
    return;
  }
  let r;
  try {
    r = await api(`/api/projects/${enc(pid)}/worktrees`);
  } catch {
    box.hidden = true;
    return;
  }
  wtRows = r?.worktrees || [];
  if (wtRows.length) {
    try {
      const pr = await api("/api/v2/previews");
      for (const [id, p] of [...wtPreviews]) if (p.status !== "starting") wtPreviews.delete(id);
      for (const p of pr?.previews || []) if (p?.id) wtPreviews.set(p.id, p);
    } catch { /* previews are optional */ }
  }
  renderWorktreeRows();
}
async function worktreePreviewAction(btn) {
  const workerId = btn.dataset.wtPreview || btn.dataset.wtStop || btn.dataset.wtOpen;
  const id = previewIdOf(workerId);
  if (btn.dataset.wtOpen) {
    const p = wtPreviews.get(id);
    if (p?.url) openInBuiltinBrowser(p.url);
    return;
  }
  if (btn.dataset.wtStop) {
    try { await api("/api/v2/previews/stop", { id }); toast("Preview stopped", { ms: 1800 }); } catch (e) { toast(`Stop failed: ${e.message}`, { error: true }); }
    wtPreviews.delete(id);
    renderWorktreeRows();
    return;
  }
  const w = wtRows.find((x) => x.workerId === workerId);
  if (!w?.path) {
    toast("This worktree is no longer listed", { error: true });
    return;
  }
  wtPreviews.set(id, { id, status: "starting" });
  renderWorktreeRows();
  try {
    const r = await api("/api/v2/previews/start", { id, worktreePath: w.path });
    wtPreviews.set(id, r);
    if (r?.status === "ready" && r.url) {
      toast(`Preview ready on port ${r.port}${r.script ? ` (npm run ${r.script})` : ""}`, { ms: 2400 });
      openInBuiltinBrowser(r.url);
    }
  } catch (e) {
    wtPreviews.delete(id);
    toast(`Preview failed: ${e.data?.reason || e.message}`, { error: true });
  }
  renderWorktreeRows();
}
$("#diffWorktrees").addEventListener("click", (e) => {
  const p = e.target.closest("[data-wt-preview],[data-wt-stop],[data-wt-open]");
  if (p) {
    worktreePreviewAction(p);
    return;
  }
  const b = e.target.closest("[data-wt-diff],[data-wt-merge],[data-wt-discard]");
  if (b) worktreeAction(b);
});
function worktreeAction(btn) {
  const kind = btn.dataset.wtDiff ? "diff" : btn.dataset.wtMerge ? "merge" : "discard";
  const workerId = btn.dataset.wtDiff || btn.dataset.wtMerge || btn.dataset.wtDiscard;
  const w = workerById(workerId);
  const projectId = w?.worktree?.projectId || S.st?.activeProjectId || "";
  const branch = w?.worktree?.branch || `hmd/${workerId}`;
  if (!projectId) {
    toast("Select the bee's project first", { error: true });
    return;
  }
  setTab("diffs");
  if (kind === "diff") {
    diffSource = { kind: "worktree", workerId, projectId, branch };
    diffFile = null;
    loadDiffs();
    return;
  }
  if (kind === "merge") {
    confirmBar({
      title: `Merge ${branch} into ${S.git?.branch || "the current branch"}?`,
      detail: "The bee's changes are committed on its own hmd/* branch, then merged with --no-ff. Refused (nothing touched) if your working tree is dirty or the merge would conflict.",
      okLabel: "Merge",
      run: async () => {
        const r = await api(`/api/projects/${enc(projectId)}/worktrees/${enc(workerId)}/merge`, { confirm: true });
        toast(r.merged ? `Merged ${branch} into ${r.into}` : "Nothing to merge — the bee made no changes");
      },
    });
  } else {
    confirmBar({
      title: `Discard ${branch}?`, danger: true, okLabel: "Discard",
      detail: "Removes the bee's worktree folder and deletes its hmd/* branch. Unmerged changes in it are lost.",
      run: async () => {
        await apiDelete(`/api/projects/${enc(projectId)}/worktrees/${enc(workerId)}?confirm=1`);
        toast(`Discarded ${branch}`);
        if (diffSource?.workerId === workerId) diffSource = null;
      },
    });
  }
}

// ==== Git actions — commit, push and pull request, each one confirmed by hand ====
// ---- v1.2.5 Wave 3: Git Actions (Commit / Push / Open PR). HARD RULE: every action needs a click + inline confirm.
const gitBar = $("#gitActBar");
function closeGitBar() {
  gitBar.hidden = true;
  gitBar.innerHTML = "";
}
function gitBarError(err) {
  const out = gitBar.querySelector(".gab-out");
  if (!out) {
    toast(err.message, { error: true });
    return;
  }
  const d = err?.data || {};
  const list = (label, arr) => (Array.isArray(arr) && arr.length ? `<div class="gab-list"><b>${label}</b>${arr.slice(0, 30).map((f) => `<code>${esc(f)}</code>`).join("")}</div>` : "");
  out.hidden = false;
  out.innerHTML = `<span class="gab-err">${esc(err.message)}</span>${list("Conflicting files:", d.conflicts)}${list("Uncommitted files:", d.dirty)}`;
}
/** Inline confirmation bar: nothing runs until the user clicks the confirm button. */
function confirmBar({ title, detail = "", okLabel = "Confirm", danger = false, run }) {
  gitBar.hidden = false;
  gitBar.innerHTML = `<div class="gab-row"><div class="gab-text"><b>${esc(title)}</b>${detail ? `<span class="muted">${esc(detail)}</span>` : ""}</div><div class="gab-btns"><button type="button" class="btn sm" data-gab-cancel>Cancel</button><button type="button" class="btn sm ${danger ? "danger" : "primary"}" data-gab-ok>${esc(okLabel)}</button></div></div><div class="gab-out" hidden></div>`;
  const ok = gitBar.querySelector("[data-gab-ok]");
  ok.focus();
  ok.onclick = async () => {
    ok.disabled = true;
    try {
      await run();
      closeGitBar();
      loadDiffs();
    } catch (err) {
      ok.disabled = false;
      gitBarError(err);
    }
  };
}
gitBar.addEventListener("click", (e) => { if (e.target.closest("[data-gab-cancel]")) closeGitBar(); });
gitBar.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.stopPropagation();
    closeGitBar();
  }
});
const gitProject = () => {
  const pid = S.st?.activeProjectId;
  if (!pid || !S.git || S.git.noGit) {
    toast("Git Actions need a git project", { error: true });
    return null;
  }
  return pid;
};

$("#gitActCommit").onclick = () => {
  const pid = gitProject();
  if (!pid) return;
  gitBar.hidden = false;
  gitBar.innerHTML = `<form class="gab-commit" data-gab-commit>
    <textarea class="gab-msg" rows="3" maxlength="5000" placeholder="Commit message (required)" aria-label="Commit message"></textarea>
    <div class="gab-row"><label class="chk" data-tip="git add -A before committing (otherwise only already-staged changes are committed)"><input type="checkbox" class="gab-stage" checked><span>Stage all</span></label>
    <button type="button" class="btn sm" data-gab-draft data-tip="Draft a concise message from the diff (editable)">✨ Draft message</button><span class="gab-spacer"></span>
    <button type="button" class="btn sm" data-gab-cancel>Cancel</button><button type="submit" class="btn sm primary">Commit</button></div><div class="gab-out" hidden></div></form>`;
  const form = gitBar.querySelector("[data-gab-commit]");
  const ta = form.querySelector(".gab-msg");
  ta.focus();
  form.querySelector("[data-gab-draft]").onclick = async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      const r = await api(`/api/projects/${enc(pid)}/git/draft-message`, {});
      if (r.message) ta.value = r.message; else toast("No changes to describe");
    } catch (err) {
      gitBarError(err);
    }
    b.disabled = false;
    ta.focus();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const message = ta.value.trim();
    if (!message) {
      gitBarError(new Error("The commit message cannot be empty"));
      return;
    }
    const sub = form.querySelector("[type=submit]");
    sub.disabled = true;
    try {
      const r = await api(`/api/projects/${enc(pid)}/git/commit`, { confirm: true, message, stageAll: form.querySelector(".gab-stage").checked });
      toast(`Committed ${String(r.commit || "").slice(0, 7)} on ${r.branch || "HEAD"}`);
      closeGitBar();
      loadDiffs();
    } catch (err) {
      sub.disabled = false;
      gitBarError(err);
    }
  };
};
$("#gitActPush").onclick = () => {
  const pid = gitProject();
  if (!pid) return;
  const br = S.git.branch;
  if (!br) {
    toast("Detached HEAD — check out a branch to push", { error: true });
    return;
  }
  confirmBar({
    title: `Push ${br} to origin?`, okLabel: "⇡ Push",
    detail: `git push -u origin ${br} — never --force.`,
    run: async () => { const r = await api(`/api/projects/${enc(pid)}/git/push`, { confirm: true }); toast(`Pushed ${r.branch} to ${r.remote}`); },
  });
};
$("#gitActOpenPr").onclick = async () => {
  const pid = gitProject();
  if (!pid) return;
  let d;
  try {
    d = await api(`/api/projects/${enc(pid)}/git/pr-draft`);
  } catch (err) {
    toast(err.message, { error: true });
    return;
  }
  gitBar.hidden = false;
  gitBar.innerHTML = `<form class="gab-commit" data-gab-pr>
    <div class="gab-text"><b>Open a pull request: ${esc(d.branch)} → ${esc(d.base)}</b><span class="muted">Uses gh pr create when GitHub CLI is installed &amp; signed in, otherwise opens the GitHub compare page in your browser. Push the branch first.</span></div>
    <input class="gab-title" maxlength="200" value="${esc(d.title)}" aria-label="PR title">
    <textarea class="gab-msg" rows="5" aria-label="PR description">${esc(d.body)}</textarea>
    <div class="gab-row"><label class="chk"><input type="checkbox" class="gab-draftpr"><span>Draft PR</span></label><span class="gab-spacer"></span>
    <button type="button" class="btn sm" data-gab-cancel>Cancel</button><button type="submit" class="btn sm primary">⤴ Open PR</button></div><div class="gab-out" hidden></div></form>`;
  const form = gitBar.querySelector("[data-gab-pr]");
  form.onsubmit = async (e) => {
    e.preventDefault();
    const sub = form.querySelector("[type=submit]");
    sub.disabled = true;
    try {
      const r = await api(`/api/projects/${enc(pid)}/git/pr`, { confirm: true, base: d.base, title: form.querySelector(".gab-title").value, body: form.querySelector(".gab-msg").value, draft: form.querySelector(".gab-draftpr").checked });
      toast(r.via === "gh" ? `PR opened${r.url ? `: ${r.url}` : ""}` : "Opened the GitHub compare page in your browser", { ms: 4000 });
      closeGitBar();
    } catch (err) {
      sub.disabled = false;
      gitBarError(err);
    }
  };
};

// ==== CLI terminal and sign-in bar ====
const TERM_KINDS = [["claude", "Claude CLI", "claude"], ["codex", "Codex CLI", "codex"], ["agy", "Antigravity CLI", "agy"], ["qwen", "Qwen CLI", "qwen"], ["powershell", "PowerShell", null]];
const TERM_SHORT = { claude: "Claude", codex: "Codex", agy: "AGY", qwen: "Qwen", powershell: "PS" };
const termOut = $("#termOut");
function termAppend(text, cls = "") {
  const clean = String(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, ""); // eslint-disable-line no-control-regex
  const atBottom = termOut.scrollHeight - termOut.scrollTop - termOut.clientHeight < 40;
  const span = document.createElement("span");
  if (cls) span.className = cls;
  span.textContent = clean;
  termOut.appendChild(span);
  while (termOut.childNodes.length > 4000) termOut.removeChild(termOut.firstChild);
  if (atBottom) termOut.scrollTop = termOut.scrollHeight;
}
function renderTermBar() {
  const s = S.term.session; const clis = S.prov?.clis || {};
  $("#termPills").innerHTML = TERM_KINDS.map(([id, label, cli]) => {
    const ok = !cli || clis[cli]?.found;
    return `<button class="pill-btn${s?.running && s.kind === id ? " on" : ""}" data-kind="${id}" ${ok ? "" : "disabled"} data-tip="${ok ? `Start an interactive ${label} session` : `${label} not installed`}"><span class="dot${ok ? " on" : ""}"></span><span class="lbl">${label}</span><span class="ab">${TERM_SHORT[id] || label}</span></button>`;
  }).join("");
  $("#termStatus").textContent = s ? (s.running ? `${s.label} · running · pid ${s.pid ?? "?"}` : `${s.label} · exited${s.exitCode != null ? ` (${s.exitCode})` : ""}`) : "idle";
  $("#termStop").disabled = !s?.running;
  $("#termInput").disabled = !s?.running;
}
async function loadTerminal() {
  try {
    const st = await api("/api/terminal/status");
    if (st.session?.id !== S.term.session?.id) {
      termOut.textContent = "";
      if (st.backlog) termAppend(st.backlog);
    }
    S.term.session = st.session;
  } catch { /* server offline */ }
  renderTermBar();
  if (S.term.session?.running) $("#termInput").focus();
}
async function startTerminal(kind) {
  termOut.textContent = "";
  // v2.3 CTX-02: the open chat's project; no project (New Chat / standalone chat) -> explicit noProject so the server
  // starts in the home folder instead of falling back to the workspace's active project
  const pid = currentProjectId();
  try { const s = await api(`/api/terminal/start?projectId=${encodeURIComponent(pid || "")}`, pid ? { kind } : { kind, noProject: true, projectId: "" }); S.term.session = s; termAppend(`[started ${s.label} · pid ${s.pid}]\n`, "sys"); renderTermBar(); $("#termInput").focus(); return s; }
  catch (err) {
    termAppend(`[${err.message}]\n`, "err");
    return null;
  }
}
$("#termPills").addEventListener("click", (e) => {
  const b = e.target.closest("[data-kind]");
  if (!b || b.disabled) return;
  startTerminal(b.dataset.kind);
});
$("#termStop").onclick = async () => {
  try { await api("/api/terminal/stop", { id: S.term.session?.id }); } catch (e) { toast(e.message, { error: true }); }
};
const termHistory = [];
let termHi = 0;
$("#termForm").onsubmit = async (e) => {
  e.preventDefault();
  const inp = $("#termInput");
  const v = inp.value;
  if (!S.term.session?.running) return;
  termAppend(`› ${v}\n`, "echo");
  termHistory.push(v);
  termHi = termHistory.length;
  inp.value = "";
  try {
    await api("/api/terminal/input", { id: S.term.session.id, data: v + "\n" });
  } catch (err) {
    termAppend(`[${err.message}]\n`, "err");
  }
};
$("#termInput").addEventListener("keydown", (e) => {
  if (e.key === "ArrowUp" && termHi > 0) {
    termHi--;
    e.target.value = termHistory[termHi];
    e.preventDefault();
  }
  if (e.key === "ArrowDown") {
    termHi = Math.min(termHistory.length, termHi + 1);
    e.target.value = termHistory[termHi] || "";
    e.preventDefault();
  }
});

// ------------------------------------------------------------------ v1.2.1 first-launch setup bar (installer preset)
// Lists the CLIs ticked on the installer's "Select Installed AI CLIs" page: green Ready, or an amber pill that opens
// the CLI Terminal pre-ready for that CLI's sign-in (or Settings → CLI Paths when the CLI was not found).
const SETUP_CLI = {
  agy: ["Antigravity", "agy login"], claude: ["Claude Code", "claude auth login"], codex: ["Codex", "codex login"], qwen: ["Qwen Code", "qwen"],
  copilot: ["Copilot", "copilot login"], aider: ["Aider", "aider"], opencode: ["OpenCode", "opencode auth login"],
};
const EXTERNAL_SIGNIN_CLIS = ["agy", "claude", "codex", "qwen", "copilot", "opencode"]; // v1.2.23: real TTY sign-in window
const NATIVE_LOGIN_KINDS = ["claude", "qwen"]; // fallback when running inside the piped CLI Terminal tab
function setupItem(cli) {
  if (cli === "local") {
    if (!S.prov) return { state: "wait" };
    return S.prov.localModels?.some((m) => m.available) ? { state: "ready" } : { state: "missing", text: "Not running" };
  }
  const login = SETUP_CLI[cli][1];
  const clis = S.prov?.clis;
  if (!clis) return { state: "wait", login };
  const c = clis[cli];
  if (!c?.found) return { state: "missing", text: "Not found", login };
  if (c.verified === false) return { state: "signin", login };
  if (cli === "agy" && S.prov.telemetry?.agy && !S.prov.telemetry.agy.ok) return { state: "signin", login };
  return { state: "ready", login };
}
// v1.2.22: installed login CLIs reporting needsSignIn, deduplicated by CLI (claude covers Claude + Fable), in priority
// order. muted = also list the ones whose reminder the user hid (settings.mutedSignInClis).
function signInWaiting({ muted = false } = {}) {
  const hide = new Set(muted ? [] : (S.st?.settings?.mutedSignInClis || []));
  const out = [];
  for (const p of S.prov?.providers || []) {
    const cli = p?.cli;
    if (p?.needsSignIn !== true || !cli || !SETUP_CLI[cli] || out.includes(cli) || hide.has(cli)) continue;
    out.push(cli);
  }
  return out;
}
const signInName = (cli) => SETUP_CLI[cli]?.[0] || cli;
async function saveMutedSignIn(list) {
  const prev = S.st?.settings?.mutedSignInClis || [];
  if (S.st?.settings) S.st.settings = { ...S.st.settings, mutedSignInClis: list }; // optimistic
  renderSetupBar();
  try {
    const s = await api("/api/settings", { mutedSignInClis: list });
    if (S.st) S.st.settings = s;
  }
  catch (err) {
    if (S.st?.settings) S.st.settings = { ...S.st.settings, mutedSignInClis: prev };
    toast(`Not saved: ${err.message}`, { error: true });
  }
  renderSetupBar();
}
async function recheckSignIn(btn = null) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Checking…";
  }
  try { const r = await api("/api/setup/recheck", {}); if (r?.providers) { S.prov = r; renderCharts(); renderModels(); renderKpis(); } }
  catch (err) { toast(`Re-check failed: ${err.message}`, { error: true }); }
  renderSetupBar();
}
function renderSetupBar() {
  const bar = $("#setupBar"); const sp = S.st?.setupPreset;
  // v1.2.22 priority mode 1: live "Sign in needed" for every installed login CLI waiting on sign-in (works even after
  // the first-launch installer bar was dismissed). Mode 2 (below): the installer preset bar, unchanged.
  const waiting = POPOUT ? [] : signInWaiting();
  if (waiting.length) {
    bar.hidden = false;
    bar.dataset.mode = "signin";
    const chips = waiting.map((cli) => {
      const name = signInName(cli);
      const login = SETUP_CLI[cli][1];
      return `<span class="sb-item sb-signin" data-signin-cli="${esc(cli)}"><span class="sb-name">${esc(name)}</span><button type="button" class="sb-act" data-setup-cli="${esc(cli)}" data-tip="Open an interactive sign-in window for ${esc(name)}: ${esc(login)}">Sign in · <code>${esc(login)}</code></button><button type="button" class="sb-mute" data-mute-signin="${esc(cli)}" aria-label="${esc(`Hide reminder for ${name}`)}" data-tip="${esc(`Hide reminder for ${name}`)}">×</button></span>`;
    }).join("");
    bar.innerHTML = `<span class="sb-title sb-title-signin">Sign in needed</span><div class="sb-items">${chips}</div><button type="button" class="sb-recheck" data-recheck-signin data-tip="Re-check sign-in status now">Recheck</button>`;
    return;
  }
  delete bar.dataset.mode;
  const items = sp && !sp.dismissed && !POPOUT ? [...(sp.selectedClis || []).filter((k) => SETUP_CLI[k]), ...(sp.localModels ? ["local"] : [])] : [];
  bar.hidden = !items.length;
  if (bar.hidden) {
    bar.innerHTML = "";
    return;
  }
  const chips = items.map((cli) => {
    const name = cli === "local" ? "Local models" : SETUP_CLI[cli][0];
    const it = setupItem(cli);
    const tip = it.login ? `Sign-in command: ${it.login}` : "Ollama or LM Studio on this PC";
    let badge;
    if (it.state === "ready") badge = `<span class="sb-ok">✓ Ready</span>`;
    else if (it.state === "wait") badge = `<span class="sb-wait">checking…</span>`;
    else if (it.state === "signin")
      badge = `<button type="button" class="sb-act" data-setup-cli="${cli}" data-tip="Open an interactive sign-in window for ${esc(name)}: ${esc(it.login)}">Sign in · <code>${esc(it.login)}</code></button>`;
    else badge = `<button type="button" class="sb-act" data-setup-cli="${cli}" data-setup-missing="1" data-tip="Open Settings → CLI Paths & Local Models">${esc(it.text)}</button>`;
    return `<span class="sb-item" data-tip="${esc(tip)}"><span class="sb-name">${esc(name)}</span>${badge}</span>`;
  }).join("");
  bar.innerHTML = `<span class="sb-title">Installer setup</span><div class="sb-items">${chips}</div><button type="button" class="sb-x" data-setup-dismiss aria-label="Dismiss setup bar" data-tip="Hide this bar for good">×</button>`;
}
async function setupSignIn(cli, missing) {
  if (missing || !SETUP_CLI[cli]) { settings.open("clis"); return; }
  // v1.2.23: launch a real native interactive terminal window (real TTY) so TUI sign-ins like Qwen Code / OpenCode
  // and browser-OAuth commands like `claude auth login` / `copilot login` work cleanly and auto-recheck on exit.
  if (EXTERNAL_SIGNIN_CLIS.includes(cli)) {
    try {
      const r = await api("/api/setup/signin", { cli });
      if (r?.ok && r.mode === "external") {
        toast(`Opened ${SETUP_CLI[cli][0]} sign-in window — complete login there and close it to unlock automatically.`);
        return;
      }
      if (r && r.fallback !== "terminal") {
        toast(`Could not start ${SETUP_CLI[cli][0]} sign-in`, { error: true });
        return;
      }
    } catch (err) {
      toast(`Sign-in failed: ${err.message}`, { error: true });
      return;
    }
  }
  const c = S.prov?.clis?.[cli];
  setTab("terminal");
  if (NATIVE_LOGIN_KINDS.includes(cli)) {
    await startTerminal(cli);
    return;
  }
  if (!(await startTerminal("powershell"))) return;
  const [, ...args] = SETUP_CLI[cli][1].split(" ");
  const exe = c?.path ? `& '${String(c.path).replace(/'/g, "''")}'` : cli;
  const inp = $("#termInput");
  inp.value = [exe, ...args].join(" ");
  inp.focus();
  termAppend(`[press Enter to run the ${SETUP_CLI[cli][0]} sign-in]\n`, "sys");
}
$("#setupBar").addEventListener("click", async (e) => {
  // v1.2.22: mute one CLI's sign-in reminder / re-check sign-in status now
  const mute = e.target.closest("[data-mute-signin]");
  if (mute) {
    const cli = mute.dataset.muteSignin;
    const cur = S.st?.settings?.mutedSignInClis || [];
    if (!cur.includes(cli)) await saveMutedSignIn([...cur, cli]);
    return;
  }
  const re = e.target.closest("[data-recheck-signin]");
  if (re) {
    await recheckSignIn(re);
    return;
  }
  if (e.target.closest("[data-setup-dismiss]")) {
    $("#setupBar").hidden = true;
    try { const r = await api("/api/setup/dismiss", {}); if (S.st) S.st.setupPreset = r.setupPreset; } catch (err) { toast(`Not saved: ${err.message}`, { error: true }); }
    renderSetupBar();
    return;
  }
  const b = e.target.closest("[data-setup-cli]");
  if (b) setupSignIn(b.dataset.setupCli, b.dataset.setupMissing === "1");
});

// ==== Dashboard — usage, model order, protocol and Start Work (WRK-12) ====
const usageOf = (p) => p.usage || {};
// v1.2 Live Usage: Minimal / Expanded views + instant tooltips (web/usage_chart.js).
const usage = createUsage($("#usage"), { getProviders: () => S.prov?.providers || [], getLive: () => S.prov?.telemetry?.live, color: providerColor, shortName, longName });
try { attachUsageLedgerSummary($("#usage"), { toggleIn: $("#uHead"), load: ({ sinceMs }) => api(`/api/v2/usage/ledger${sinceMs ? `?since=${encodeURIComponent(sinceMs)}` : ""}`), // v2.0.0 Int 4A
  projectNames: () => Object.fromEntries((S.st?.projects || []).map((p) => [p.id, p.name])), colorFor: (key, g) => (g === "provider" ? providerColor(key) : null),
  onToggle: (open) => { // v2.6.1: the open Ledger takes the pane body, the bars step aside until it closes
    const panel = document.querySelector('.dpanel[data-panel="charts"]');
    if (!panel) return;
    if (open) panel.dataset.ledgerOpen = "1"; else delete panel.dataset.ledgerOpen;
    if (panel.parentElement) panel.parentElement.scrollTop = 0;
    dockDensity?.refresh("charts");
  } }); } catch (e) { console.warn("[v2] usage ledger", e); }
function renderCharts() { usage.render(); }
// v1.2 Commands strip: provider / effort / context pills editing the chat composer's slash prefix.
const commandsStrip = createCommandsStrip($("#cmdStrip"), {
  input: () => $("#composer"), color: providerColor,
  beforeEdit: () => {
    if (POPOUT) {
      toast("The Commands strip edits the main window's chat — re-dock it to use", { ms: 2600 });
      return;
    }
    if (!dock.isVisible("chat")) setTab("chat");
  },
});
$("#cmdStrip").addEventListener("click", () => autosizeComposer());
const prioCycle = createPriorityCycle();
// v1.2.18: cards rendered in LIVE READS (installed, or with usage data); the rest are summarized as "+N not installed".
const isShownProvider = (p) => (p.available || usageOf(p).weeklyPct != null) && !p.needsApiKey && !p.needsSignIn; // v1.2.21: BYOK w/o key stays hidden; v1.2.22: + waiting on sign-in
let modelDrag = null;
let pendingModelsRender = false;
// v2.8.4 (HST-12): image tools strip on the MODEL CONTROLS title bar (outside #models, so a card drag or redraw never touches it)
const toolCooldowns = createToolCooldowns({ el: $("#toolCooldowns"), api, toast, geminiSeat: () => (S.prov?.providers || []).some((p) => p.id === "gemini" && p.available && !p.needsSignIn && p.enabled !== false), openSettings: () => settings.open("local_image") });
void toolCooldowns.load();
function renderModels() {
  // v1.2.18: background SSE / telemetry redraws wait while a card is being dragged (the drag owns #models' DOM)
  if (modelDrag?.isDragging()) { pendingModelsRender = true; return; }
  pendingModelsRender = false;
  const all = S.prov?.providers || [];
  prioCycle.observe(all);
  // v1.2.20: two slim sections - "Quota models" (7d / 5h bars) and "Budget, BYOK & Local" (one-row cards). The #n badge
  // stays each provider's true global priority rank; a drag reorders only within its own section.
  const { quota, unmetered, hidden, needsSignIn, needsApiKey, notInstalled } = splitModelGroups(all);
  // v1.2.30: .mc-short + .mc-pct only show in the compact / ultra-thin chip forms ("#1 G-Opus 52% NORMAL", web/dock_density.js)
  const head = (p, n, col, pct = null) => `<div class="mc-head"><span class="n" style="color:${esc(col)}">#${n}</span><span class="mc-short">${esc(shortName(p.id))}</span>${pct == null ? "" : `<span class="mc-pct">${esc(fmtPct(pct))}</span>`}<span class="mc-name">${esc(longName(p.id))}</span><button class="prio ${esc(p.prio)}" data-prio="${esc(p.id)}" data-tip="Click to step BURN ↔ NORMAL ↔ SAVE">${esc(String(p.prio).toUpperCase())}</button></div>`;
  const card = (p, quotaCard) => {
    const u = usageOf(p); const n = all.indexOf(p) + 1; const col = providerColor(p.id);
    const tier = p.tier === "local" ? "local · free" : p.tier;
    const cls = `mcard ${quotaCard ? "mcard-quota" : "mcard-compact"}${p.enabled === false ? " off" : ""}`;
    const plan = p.plan?.label ? ` · Plan: ${esc(p.plan.label)}` : ""; // v1.2.29 subscription tier in the hover tooltip
    const tip = `${esc(p.label || longName(p.id))} · ${esc(tier)}${plan} · drag to reorder priority`;
    if (!quotaCard) return `<div class="${cls}" data-id="${esc(p.id)}" data-tip="${tip}">${head(p, n, col)}</div>`;
    const bar = (v, pace) => `<span class="mc-bar"><i style="width:${v == null ? 0 : Math.min(100, v)}%;background:${esc(col)}"></i>${pace != null ? `<b style="left:${Math.min(100, pace)}%"></b>` : ""}</span>`;
    return `<div class="${cls}" data-id="${esc(p.id)}" data-tip="${tip}">${head(p, n, col, u.weeklyPct)}<div class="mc-bars">
      <div class="mc-row"><span>7d</span>${bar(u.weeklyPct, u.weeklyPacePct ?? elapsedPace(u.weeklyResetsAt, 168 * 3.6e6) ?? (u.weeklyPct === 0 && !u.weeklyResetsAt ? 0 : null))}<span class="v">${fmtPct(u.weeklyPct)}</span></div>
      <div class="mc-row"><span>5h</span>${bar(u.fiveHPct, u.fiveHPacePct ?? elapsedPace(u.fiveHResetsAt, 5 * 3.6e6) ?? (u.fiveHPct === 0 && !u.fiveHResetsAt ? 0 : null))}<span class="v">${fmtPct(u.fiveHPct)}</span></div></div></div>`;
  };
  const both = quota.length > 0 && unmetered.length > 0;
  let html = "";
  if (quota.length) html += (both ? `<div class="models-sec-head"><span>Quota models</span></div>` : "") + `<div class="models-grid models-quota" data-mgroup="quota">${quota.map((p) => card(p, true)).join("")}</div>`;
  if (unmetered.length) html += `<div class="models-sec-head"><span>Budget, BYOK &amp; Local</span></div><div class="models-grid models-compact" data-mgroup="unmetered">${unmetered.map((p) => card(p, false)).join("")}</div>`;
  // v1.2.22: installed login CLIs waiting on sign-in (deduped by CLI) get a clickable amber "Sign in: ..." button
  const signClis = [...new Set(needsSignIn.map((p) => p?.cli).filter(Boolean))];
  const signBtn = signClis.length ? `<button type="button" class="models-signin-btn" data-open-signin="${esc(signClis[0])}" data-tip="${esc(`Waiting on sign-in: ${signClis.map(signInName).join(", ")} · click to open an interactive sign-in window`)}">Sign in: ${esc(signClis.map(signInName).join(", "))}</button>` : "";
  if (signBtn && needsApiKey.length + notInstalled.length === 0) html += `<div class="models-hidden muted">${signBtn}</div>`;
  else if (hidden > 0) {
    // v1.2.21: "+2 not installed · 2 need API key" - BYOK harnesses (Aider / OpenCode) stay hidden until a key exists
    const keyTxt = `${needsApiKey.length} ${needsApiKey.length === 1 ? "needs" : "need"} API key`;
    const txt = notInstalled.length && needsApiKey.length ? `+${notInstalled.length} not installed · ${keyTxt}` : needsApiKey.length ? `+${keyTxt}` : `+${notInstalled.length} not installed`;
    const names = (l) => l.filter(Boolean).map((p) => longName(p.id)).join(", ");
    const tip = [needsApiKey.length ? `Needs API key: ${names(needsApiKey)}` : "", notInstalled.length ? `Not installed: ${names(notInstalled)}` : ""].filter(Boolean).join(" · ");
    if (!signBtn) html += `<div class="models-hidden muted" data-tip="${esc(tip)}">${esc(txt)}</div>`;
    else html += `<div class="models-hidden muted">${signBtn}<span class="models-hidden-txt" data-tip="${esc(tip)}">${esc(txt)}</span></div>`;
  }
  setHtml($("#models"), html);
  toolCooldowns.render();
}
{
  // v1.2.18: Pointer Events reorder (web/model_drag.js) — native HTML5 drag is unreliable in WebView2.
  const box = $("#models");
  modelDrag = attachModelDrag(box, {
    gap: 6,
    onDrop: async ({ dragId, insertBeforeId, groupIds }) => {
      const all = S.prov?.providers || [];
      // v1.2.20: section-scoped - only the dragged card's section moves; every other provider keeps its slot
      const order = applyProviderOrder(all.map((p) => p.id), groupIds?.length ? groupIds : all.filter(isShownProvider).map((p) => p.id), dragId, insertBeforeId);
      // optimistic: show the new order at once (no snap-back flash), then persist and re-read the server's truth
      const byId = new Map(all.map((p) => [p.id, p]));
      S.prov = { ...S.prov, order, providers: order.map((id) => byId.get(id)).filter(Boolean) };
      renderModels(); renderCharts();
      try { await api("/api/priority", { order }); } catch (err) { toast(err.message, { error: true }); }
      await refreshProviders();
    },
    onEnd: () => { if (pendingModelsRender) renderModels(); },
  });
  box.addEventListener("click", async (e) => {
    // v1.2.22: "Sign in: <CLI>" opens the CLI Terminal ready to sign in (and un-mutes that CLI's reminder)
    const si = e.target.closest("[data-open-signin]");
    if (si) {
      const cli = si.dataset.openSignin;
      const cur = S.st?.settings?.mutedSignInClis || [];
      if (cur.includes(cli)) saveMutedSignIn(cur.filter((x) => x !== cli));
      setupSignIn(cli, false);
      return;
    }
    const b = e.target.closest("[data-prio]"); if (!b) return;
    const p = S.prov.providers.find((x) => x.id === b.dataset.prio);
    if (!p) return;
    const next = prioCycle.peek(p.id, p.prio);
    try { await api("/api/priority", { id: p.id, prio: next.prio }); prioCycle.commit(p.id, next.prio, next.dir); await refreshProviders(); } catch (err) { toast(err.message, { error: true }); }
  });
}
/** v1.2.15: is any work running right now (a busy thread, a thinking Queen / Direct reply, queued or buzzing bees)? */
function workRunning() {
  if (S.busy.size || [...S.thinking.values()].some(Boolean)) return true;
  return (S.st?.workers || []).some((w) => ["queued", "starting", "working"].includes(w.status));
}
/**
 * Start / Pause label. v1.2.15: "Start" while the protocol is paused OR nothing is running; "Pause" only while work runs
 * (it used to read Pause with "No active wave" and nothing running, and a click then set Wind Down).
 */
function startPauseState() {
  const p = S.st?.protocol || "normal";
  const paused = p === "wind_down" || p === "end_now";
  const running = workRunning();
  return { paused, running, start: paused || !running };
}
function renderProtocol() {
  const p = S.st?.protocol || "normal";
  $$("#protoSeg button").forEach((b) => b.classList.toggle("on", b.dataset.p === p));
  const { paused, start } = startPauseState();
  const wave = openPlannedWave();
  const sp = $("#btnStartPause");
  sp.querySelector("use").setAttribute("href", start ? "#i-play" : "#i-pause");
  sp.querySelector(".lbl").textContent = start ? "Start" : "Pause";
  sp.className = `btn ${start ? "go" : "pause"}`;
  const runAll = wave ? `Start Work: run through every open wave in planned.md, one after another (starting with “${wave.title}”). Stops on its own when the plan is done, a card needs you, a turn fails, or a wave makes no progress` : "";
  sp.dataset.tip = paused ? (wave ? `Resume (protocol Normal) · ${runAll}` : "Resume work (protocol Normal)") : start ? (wave ? runAll : "Nothing is running and planned.md has no open wave — message Queen Bee to start work") : "Pause: finish active work, start nothing new (Wind Down)";
}
/** The active project's current planned.md wave when it still has open items, else null. */
function openPlannedWave() {
  const c = S.planned?.current;
  return c && (c.total || 0) > (c.done || 0) ? c : null;
}
/**
 * v2.3 WRK-12 whole-plan Start Work: ONE server entry point (POST /api/planned/start-run, shared with the Start Work
 * timer) runs every open planned.md wave in order and auto-advances behind its safety gates. The composer draft,
 * attachments, flags and Direct Bee Steering are left alone. resumeProtocol: Start out of Wind Down / End Now.
 */
async function startPlanRun({ resumeProtocol = false } = {}) {
  // Shares the send lock with the chat box, so Start Work and a message never go out at the same moment.
  if (S.sending) return;
  S.sending = true;
  try {
    const pid = S.planned?.projectId || currentProjectId();
    const r = await api("/api/planned/start-run", { projectId: pid || undefined, threadId: S.threadId || undefined, resumeProtocol });
    if (r?.threadId && r.threadId !== S.threadId) {
      await refreshState();
      openThread(r.threadId);
    }
    setTab("chat");
    toast(r?.message || "Start Work: running every open wave in planned.md", { ms: 3600 });
    await refreshState();
  } catch (e) { toast(e.message, { error: true }); }
  finally { S.sending = false; settleDraftSwitch(); }
}
async function setProtocol(protocol) {
  try {
    const r = await api("/api/protocol", { protocol });
    if (protocol === "end_now")
      toast(`END NOW — ${r.killed?.length || 0} worker process tree(s) stopped${r.terminalStopped ? " · terminal session closed" : ""}`);
    await refreshState();
  } catch (e) { toast(e.message, { error: true }); }
}
$("#protoSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-p]");
  if (!b) return;
  if (b.dataset.p === "end_now" && S.st?.protocol !== "end_now") {
    const lbl = b.querySelector(".lbl");
    // The first click only arms the button for 3 seconds. END NOW stops every bee, so one slip must not be enough.
    if (Date.now() - S.endArmedAt > 3000) {
      S.endArmedAt = Date.now();
      b.classList.add("armed");
      lbl.textContent = "Confirm End?";
      b.dataset.tip = "Click again to END NOW";
      setTimeout(() => {
        b.classList.remove("armed");
        lbl.textContent = "End Now";
        b.dataset.tip = "End Now — stop every worker immediately (click twice to confirm)";
      }, 3000);
      return;
    }
    b.classList.remove("armed");
    lbl.textContent = "End Now";
  }
  setProtocol(b.dataset.p);
});
$("#btnStartPause").onclick = () => {
  const { paused, running } = startPauseState();
  const wave = openPlannedWave();
  // Start while paused: resume (protocol Normal); with an open planned.md wave it also resumes the whole-plan run
  if (paused) return wave && !running ? startPlanRun({ resumeProtocol: true }) : setProtocol("normal");
  if (running) return setProtocol("wind_down"); // Pause: only while work runs
  // Start while idle never sets Wind Down. Open planned.md waves -> run the whole plan; no plan -> point at the Queen.
  if (wave) return startPlanRun();
  toast("Nothing is running and planned.md has no open wave. Add waves to planned.md (or message Queen Bee), then click Start to run through every open wave.", { ms: 3800 });
  setTab("chat");
  composer.focus();
};
async function loadPlanned() {
  const pid = currentProjectId();
  if (!pid) {
    S.planned = null;
    renderWave();
    renderProtocol();
    planPanel.render(null);
    return;
  }
  try {
    const res = await api(`/api/planned?projectId=${encodeURIComponent(pid)}`);
    if (currentProjectId() !== pid) return;
    S.planned = res;
  } catch { if (currentProjectId() === pid) S.planned = null; }
  renderWave();
  renderProtocol();
  planPanel.render(S.planned);
}
function activeBees() { return (S.st?.workers || []).filter((w) => w.status === "working" && w.role !== "queen"); }
function renderWave() {
  const c = S.planned?.current;
  const act = activeBees().length;
  $("#waveTitle").textContent = c ? c.title : "No active wave";
  $("#waveMeta").textContent = c ? `${c.done}/${c.total} done · ${act} active` : `${act} active`;
  $("#waveFill").style.width = c ? `${(c.done / Math.max(1, c.total)) * 100}%` : "0%";
  const open = (S.planned?.waves || []).reduce((n, w) => n + Math.max(0, (w.total || 0) - (w.done || 0)), 0);
  const pb = $("#planBadge");
  if (pb) {
    pb.textContent = String(open);
    pb.hidden = open <= 0;
  }
}
// ==== Bees panel and key numbers — who works, who waits, who is done ====
// v1.2.1 Bees panel: Queen Bee -> Queued -> Buzzing Now -> Finished (web/bees_panel.js).
let beesFinishedOpen = localStorage.getItem("hmd_bees_finished") !== "0"; // expanded by default
// v1.2.30: finished history is paginated (50 cards, "Show 50 more" / "Show all") and filterable across every bee.
// v1.2.34: the filter text and how far the list was opened survive a restart
let beesFinishedShown = (() => {
  const v = localStorage.getItem("hmd_bees_shown");
  const n = Number(v);
  return v === "all" ? Infinity : n > FINISHED_PAGE ? n : FINISHED_PAGE;
})();
let beesFinishedFilter = localStorage.getItem("hmd_bees_filter") || "";
function saveBeesView() {
  try {
    if (beesFinishedFilter) localStorage.setItem("hmd_bees_filter", beesFinishedFilter.slice(0, 200));
    else localStorage.removeItem("hmd_bees_filter");
    if (beesFinishedShown > FINISHED_PAGE)
      localStorage.setItem("hmd_bees_shown", beesFinishedShown === Infinity ? "all" : String(beesFinishedShown));
    else localStorage.removeItem("hmd_bees_shown");
  } catch { /* storage blocked */ }
}
/** The configured Deep Queen seat: { pid, label, effort }. */
function queenSeat() {
  const qSlot = S.st?.settings?.taskModels?.queen || { providerId: "claude", model: "claude-opus-5-6", effort: "high" };
  const qPid = qSlot.providerId === "claude" && /fable/i.test(qSlot.model || "") ? "fable" : (qSlot.providerId || "claude");
  const qCatalogModel = (S.st?.modelCatalog || []).flatMap((g) => g.models || []).find((m) => m.providerId === (qSlot.providerId === "fable" ? "claude" : qSlot.providerId) && (m.model || "") === (qSlot.model || ""));
  const qEff = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra" }[qSlot.effort] || "";
  const qLabel = `${qCatalogModel?.label || (qSlot.model === "claude-opus-5-6" ? "Opus 5.6" : qSlot.model === "claude-fable-5-2" ? "Fable 5.2" : (qSlot.model || shortName(qPid)))}${qEff ? ` ${qEff}` : ""}`;
  return { pid: qPid, label: qLabel, effort: qSlot.effort || "high" };
}
// v2.6.0: which departments are expanded in the Bees panel (kept here, so a re-render never collapses them)
const beesDepts = { open: new Set(), idle: false, query: "" };
function beesStudio() {
  const c = studioCtx();
  if (!c.enabled) return null;
  return { enabled: true, departments: c.departments, activeJob: c.job, openDepts: beesDepts.open, idleOpen: beesDepts.idle, query: beesDepts.query };
}
function renderBees() {
  dock.setTitle("bees", "Bees");
  const root = $("#bees");
  const f = document.activeElement?.matches?.("[data-bz-filter], [data-dept-filter]") && root.contains(document.activeElement) ? document.activeElement : null;
  const sel = f ? [f.selectionStart, f.selectionEnd] : null;
  const fSel = f?.matches("[data-dept-filter]") ? "[data-dept-filter]" : "[data-bz-filter]";
  const deptKey = root.contains(document.activeElement) ? document.activeElement.dataset?.deptToggle || null : null; // keyboard users keep their row
  const allTop = root.querySelector("[data-bz-scroll]")?.scrollTop || 0; // v2.6.0: with Studio on the whole panel scrolls as one
  const finTop = root.querySelector('.bz-sec[data-sec="finished"]')?.scrollTop || 0; // v1.2.30: the archive scrolls itself
  // v2.1.7: overlay the live worker_event activity (fresher than the once-a-minute persisted record) on running bees
  const workers = (S.st?.workers || []).map((w) => (w?.status === "working" && beeActivity.has(w.id) ? { ...w, ...beeActivity.get(w.id) } : w));
  const seat = queenSeat();
  const changed = setHtml($("#bees"), beesHtml(workers, { color: providerColor, shortName, fmtElapsed, finishedOpen: beesFinishedOpen, finishedShown: beesFinishedShown, finishedFilter: beesFinishedFilter, queenLabel: seat.label, queenProviderId: seat.pid, queenEffort: seat.effort, studio: beesStudio() }));
  if (changed && f) { // a re-render replaced the filter box: keep typing where the caret was
    const nf = root.querySelector(fSel);
    if (nf) {
      nf.focus({ preventScroll: true });
      try { nf.setSelectionRange(sel[0], sel[1]); } catch { /* type=search without selection */ }
    }
  }
  if (changed && finTop) {
    const fin = root.querySelector('.bz-sec[data-sec="finished"]');
    if (fin) fin.scrollTop = finTop;
  } // a rebuild keeps the reading spot
  if (changed && allTop) {
    const box = root.querySelector("[data-bz-scroll]");
    if (box) box.scrollTop = allTop;
  }
  if (changed && deptKey)
    [...root.querySelectorAll("[data-dept-toggle]")].find((b) => b.dataset.deptToggle === deptKey)?.focus({ preventScroll: true });
  beeLive().apply(beeSections(S.st?.workers || []).buzzing.map((w) => w.id)); // v1.3.10: refill live lines, forget finished bees
  for (const id of [...beeActivity.keys()]) if (workerById(id)?.status !== "working") beeActivity.delete(id); // v2.1.7
  syncTrayBusy();
}
/** v2.1.7: rewrite each running bee's "last active Xs ago" / stall row (textContent + one class; no layout churn). */
function tickBeeIdle(now = Date.now()) {
  for (const el of $$("[data-act-at]")) {
    const at = Number(el.dataset.actAt);
    if (!at) continue;
    const stallSec = Number(el.dataset.stallSec) || WORKER_STALL_SEC;
    const idle = Math.max(0, Math.floor((now - at) / 1000));
    const text = idleLabel(idle, stallSec);
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle("stalled", isStalled(idle, stallSec));
  }
}
function beeLive() {
  return beeLiveCtl || (beeLiveCtl = createBeeLiveStatus({ root: $("#bees") }));
} // v1.3.10: created on first use
$("#bees").addEventListener("input", (e) => {
  if (e.target.matches("[data-dept-filter]")) {
    beesDepts.query = e.target.value;
    if (!e.isComposing) renderBees();
    return;
  }
  if (!e.target.matches("[data-bz-filter]")) return;
  beesFinishedFilter = e.target.value;
  beesFinishedShown = FINISHED_PAGE;
  saveBeesView();
  renderBees();
});
$("#bees").addEventListener("keydown", (e) => {
  if (e.key === "Escape" && e.target.matches("[data-dept-filter]") && e.target.value) {
    e.stopPropagation();
    beesDepts.query = "";
    renderBees();
    return;
  }
  if (e.key === "Escape" && e.target.matches("[data-bz-filter]") && e.target.value) {
    e.stopPropagation();
    beesFinishedFilter = "";
    beesFinishedShown = FINISHED_PAGE;
    saveBeesView();
    renderBees();
  }
});
$("#bees").addEventListener("click", (e) => {
  const wt = e.target.closest("[data-wt-diff],[data-wt-merge],[data-wt-discard]");
  if (wt) {
    e.stopPropagation();
    worktreeAction(wt);
    return;
  }
  const snap = e.target.closest("[data-snap-review]"); if (snap) { e.stopPropagation(); reviewSnapshot(snap.dataset.snapReview); return; } // v2.6.0
  const s = e.target.closest("[data-stop]");
  if (s) {
    e.stopPropagation();
    stopWorker(s.dataset.stop);
    return;
  }
  const c = e.target.closest("[data-cancel]");
  if (c) {
    e.stopPropagation();
    stopWorker(c.dataset.cancel, "Queued bee cancelled");
    return;
  }
  if (e.target.closest("[data-more-finished]")) { beesFinishedShown += FINISHED_PAGE; saveBeesView(); renderBees(); return; }
  if (e.target.closest("[data-all-finished]")) { beesFinishedShown = Infinity; saveBeesView(); renderBees(); return; }
  if (e.target.closest("[data-less-finished]")) { beesFinishedShown = FINISHED_PAGE; saveBeesView(); renderBees(); return; }
  if (e.target.closest("[data-bz-filter], [data-dept-filter]")) return;
  const js = e.target.closest("[data-job-stop]"); if (js) { studioCards.stopRun(js.dataset.runKind, js.dataset.runId, js.dataset.jobStop); return; } // v2.6.0 Hive Studio
  const dt = e.target.closest("[data-dept-toggle]");
  if (dt) {
    const id = dt.dataset.deptToggle;
    if (!beesDepts.open.delete(id)) beesDepts.open.add(id);
    renderBees();
    return;
  }
  if (e.target.closest("[data-dept-idle]")) {
    beesDepts.idle = !beesDepts.idle;
    renderBees();
    $("#bees [data-dept-idle]")?.focus({ preventScroll: true });
    return;
  }
  const dO = e.target.closest("[data-dept-open]");
  if (dO) {
    setTab("board");
    studioTab.openDept(dO.dataset.deptOpen);
    return;
  }
  const dp = e.target.closest("[data-dept-peek]");
  if (dp) {
    peekDept(dp.dataset.deptPeek);
    return;
  }
  const db = e.target.closest("[data-dept-bee]");
  if (db) {
    inspectWorker(db.dataset.deptBee);
    return;
  }
  if (e.target.closest("[data-studio-setup]")) {
    studioSetup.open();
    return;
  }
  if (e.target.closest("[data-toggle-finished]")) {
    beesFinishedOpen = !beesFinishedOpen;
    try { localStorage.setItem("hmd_bees_finished", beesFinishedOpen ? "1" : "0"); } catch { /* storage blocked */ }
    renderBees();
    return;
  }
  const b = e.target.closest(".bz-card[data-id]");
  if (b) inspectWorker(b.dataset.id);
});
/**
 * v1.2.15 one-click Stop: the bee shows "Stopping…" at once; the server kills its process tree, confirms it is gone and
 * never relaunches it. A real failure is an error toast (no more silent swallow).
 */
async function stopWorker(id, msg = "Worker stopped") {
  const w = workerById(id);
  if (w?.status === "working" && !w.stopping) {
    w.stopping = true;
    renderBees();
    board.setWorkers(S.st.workers);
  }
  try {
    const r = await api(`/api/workers/${encodeURIComponent(id)}/stop`, {});
    if (!r?.alreadyFinished) toast(r?.cancelled ? "Queued bee cancelled" : msg, { ms: 1600 });
  } catch (e) {
    if (w) w.stopping = false;
    toast(e.message || "Stop failed", { error: true });
  }
  await refreshState();
}
setInterval(() => { // tick elapsed timers (text only)
  for (const el of $$("[data-elapsed]")) {
    const t = Number(el.dataset.elapsed);
    if (t) el.textContent = fmtElapsed(Date.now() - t);
  }
  tickBeeIdle(); // v2.1.7: bee idle / stall rows ride the same 1 s tick
}, 1000);

// ---- Command Center KPI strip
function renderKpis() {
  if (document.body.dataset.style !== "command") return;
  const provs = (S.prov?.providers || []).filter((p) => p.usage?.weeklyPct != null);
  const avg = provs.length ? provs.reduce((a, p) => a + p.usage.weeklyPct, 0) / provs.length : null;
  const hot = [...(S.prov?.providers || [])].filter((p) => p.usage?.fiveHPct != null).sort((a, b) => b.usage.fiveHPct - a.usage.fiveHPct)[0];
  const c = S.planned?.current;
  const m = metricsWidget.latest;
  const slots = S.st?.workerSlots;
  const k = [
    ["PROTOCOL", PROTO_LABEL[S.st?.protocol] || "—", S.st?.storage === "antigravity-sync" ? "synced" : "standalone"],
    ["BEES BUZZING", String(activeBees().length), `${Math.max(slots?.queued || 0, beeSections(S.st?.workers).queued.length)} queued${slots ? ` · max ${slots.max}` : ""}`],
    ["WEEKLY AVG", avg == null ? "—" : `${Math.round(avg)}%`, `${provs.length} seats`],
    ["HOTTEST 5H", hot ? `${Math.round(hot.usage.fiveHPct)}%` : "—", hot ? shortName(hot.id) : ""],
    ["WAVE", c ? `${c.done}/${c.total}` : "—", c ? c.title.replace(/^Wave\s*/i, "W") : ""],
    S.st?.metricsEnabled && m ? ["SYSTEM", `${Math.round(m.cpuPct ?? 0)}%`, `CPU · RAM ${Math.round(m.ramPct ?? 0)}%`] : ["GIT", S.git ? String(S.git.count) : "—", S.git ? `${S.git.branch} changes` : "no repo"],
  ];
  setHtml($("#kpis"), k.map(([a, b, c2]) => `<div class="kpi"><span class="k">${esc(a)}</span><span class="v">${esc(b)}<small>${esc(c2)}</small></span></div>`).join(""));
}

// ---- System metrics ----
function applyMetrics(snap) {
  const on = Boolean(snap?.enabled);
  metricsWidget.setVisible(on);
  $("#metricsOff").hidden = on;
  if (snap?.history) metricsWidget.setHistory(snap.history);
  syncMetricsPanel(on);
  renderKpis();
}
// v1.2.5: System Metrics OFF removes the Metrics panel from the layout completely (neighbours reclaim its space) and
// remembers where it sat (per layout profile); ON puts it back there and live sampling resumes. The gauge button is
// "on" only while metrics are enabled AND the panel is in the layout.
const METRICS_SPOT_KEY = "hmd_metrics_spot";
const metricsSpots = () => {
  try { return JSON.parse(localStorage.getItem(METRICS_SPOT_KEY) || "{}") || {}; } catch { return {}; }
};
function syncMetricsPanel(on) {
  if (!POPOUT && S.layout) {
    const profile = layoutNow().active;
    const spots = metricsSpots();
    if (!on && dock.hasPanel("metrics")) {
      const spot = panelSpot(dock.tree, "metrics");
      if (dock.apply({ kind: "hidePanel", panel: "metrics" }, { chip: null })) { spots[profile] = spot || {}; localStorage.setItem(METRICS_SPOT_KEY, JSON.stringify(spots)); }
    } else if (on && !dock.hasPanel("metrics") && (profile in spots || metricsUserToggle)) {
      dock.apply({ kind: "showPanel", panel: "metrics", spot: spots[profile] || null }, { chip: null, animate: "metrics" });
      delete spots[profile];
      localStorage.setItem(METRICS_SPOT_KEY, JSON.stringify(spots));
    }
  }
  metricsUserToggle = false;
  syncMetricsBtn();
}
let metricsUserToggle = false;
function syncMetricsBtn() {
  const on = Boolean(S.st?.metricsEnabled) && (POPOUT || !S.layout || dock.hasPanel("metrics"));
  $("#btnMetrics").classList.toggle("on", on);
  $("#btnMetrics").setAttribute("aria-pressed", String(on));
}

// ==== Loading — fetch the state, never let an older answer win (DAT-08) ====
// v1.2.13: while a divider is being dragged, background redraws (SSE state / providers / metrics / live worker text)
// wait and run ONCE right after the drag ends, so a busy session never competes with the resize for frames.
const idleWork = new Map();
function whenIdle(key, fn) {
  if (isResizing()) {
    idleWork.set(key, fn);
    return;
  }
  fn();
}
onResizeEnd(() => { const fns = [...idleWork.values()]; idleWork.clear(); for (const fn of fns) { try { fn(); } catch (e) { console.warn("[resize] deferred", e); } } });
/** v2.4.2 DAT-08: threads whose FULL message list the compact /api/state must ship (main chat, chat panes, side preview). */
function openThreadIds() {
  const ids = [S.threadId];
  try { for (const id of chatPanes.keys()) ids.push(threadOfPane(id)); } catch { /* panes not set up yet */ }
  try { if (sidePreview.mode === "thread") ids.push(sidePreview.threadId); } catch { /* side preview not set up yet */ }
  return ids.filter((id) => id && !isDeptPeek(id));
}
/** v2.4.2 DAT-08: does the client hold this thread's complete message list (else load it with ensureThreadMessages)? */
function threadMessagesLoaded(tid) { return threadMessagesComplete(S.st, S.fullThreads, tid); }
/** v2.4.2 DAT-08: load one inactive thread's full message list on demand (GET /api/threads/:id/messages), then re-render it. */
function ensureThreadMessages(tid) {
  if (!tid || threadMessagesLoaded(tid)) return Promise.resolve(false);
  const loads = (S.threadLoads ||= new Map());
  // The main chat, a split pane and the side panel may ask at the same time. They all wait for one download.
  if (loads.has(tid)) return loads.get(tid);
  const p = api(`/api/threads/${encodeURIComponent(tid)}/messages`).then((list) => {
    if (!Array.isArray(list) || !S.st?.messages) return false;
    S.st.messages[tid] = mergeLoadedMessages(list, S.st.messages[tid]);
    keepSettledChoices(S.st.messages);
    S.fullThreads?.add(tid);
    if (tid === S.threadId) {
      S.autoReadLastTid = null;
      S.aiHeadLastTid = null;
      unseenFrom.delete(tid);
      renderChat(true);
    } // re-baseline: old history is not "new"
    for (const id of chatPanes.keys()) if (threadOfPane(id) === tid) renderChatPane(id, true);
    if (sidePreview.mode === "thread" && sidePreview.threadId === tid) {
      const t = S.st.threads.find((x) => x.id === tid);
      if (t) splitThread(t, { focus: false });
    }
    return true;
  }).catch(() => false).finally(() => loads.delete(tid));
  loads.set(tid, p);
  return p;
}
async function refreshState() {
  const reqSeq = stateRefreshSeq.next(); // v2.4.2 DAT-08: sequence guard
  const busySince = ++busySeq;
  let st; try { st = await api(compactStateUrl(openThreadIds())); } catch (e) { toast(`Server offline: ${e.message}`, { error: true }); return; }
  if (!stateRefreshSeq.accept(reqSeq)) return; // an older, slower snapshot never overwrites a newer one already applied
  if (S.layout && isResizing()) { idleWork.set("state", refreshState); return; } // v1.2.13: landed mid divider-drag: render once it ends
  if (st?.compact) { // keep an open thread's full list when this snapshot was requested before it opened
    const full = completeThreadIds(st); // fixed per snapshot: a live SSE insert into a tail never makes it look complete
    for (const tid of openThreadIds()) {
      if (full.has(tid) || !Array.isArray(S.st?.messages?.[tid]) || !threadMessagesLoaded(tid) || !Array.isArray(st.messages?.[tid]))
        continue;
      st.messages[tid] = mergeLoadedMessages(S.st.messages[tid], st.messages[tid]);
      full.add(tid);
    }
    S.fullThreads = full;
  } else S.fullThreads = null;
  keepSettledChoices(st.messages, busySince);
  S.st = st;
  setProviderMeta(st.providerMeta); // v2.2.2 SET-05: provider labels / colors from the single server table
  spellEngine.setPersonalWords(S.st.settings?.spellDictionary);
  spellMarks.refresh(); // v1.3.26: Settings "Underline misspelled words" switch on/off takes effect at once
  spellEngine.setLearnedCorrections(S.st.settings?.spellLearned); // Options removals stop auto-correcting at once
  applyStyle(S.st.settings?.style, S.st.settings?.palette);
  if (!S.layout) { // first load: the stored layout + appearance + season become the client's working copy
    S.layout = migrateLayout(S.st.settings?.layout);
    checkAspect({ initial: true });
    dock.render();
    renderLockBtn();
    backgrounds.watchDock($("#dock"));
    const ap = withDefaults(S.st.settings?.appearance);
    appearance = ap;
    applyAppearance(appearance);
    if (ALLOW_SEASONS && isSeason(ap.season) && ap.season !== seasons.mode) seasons.set(ap.season);
  } else if (!Object.keys(appearancePatch).length) {
    // Only while no look change waits to be saved: the server's older look must not replace a newer one.
    const bg = S.st.settings?.appearance?.bgImage || null;
    appearance = withDefaults({ ...(S.st.settings?.appearance || {}), bgImage: bg });
    applyAppearance(appearance);
  }
  backgrounds.apply(S.st.settings); // v1.2.30 global slideshow + per-panel layers (idempotent)
  applyWindowEffect(appearance.windowEffect, { quiet: true });
  syncShellFlags(S.st.settings);
  if (S.audioFocus) S.audioFocus.setEnabled(S.st.settings?.voice?.singleAudioAutoPause !== false);
  if (S.voice) checkAutoReadAloud();
  if (S.aiHead) syncAiHead(); // v2.0.0 Phase 5B (S.aiHead exists only once voice + the head are set up)
  if (!keybindSaveT && Array.isArray(S.st.settings?.keybinds) && JSON.stringify(S.st.settings.keybinds) !== JSON.stringify(keybindRows))
    applyKeybinds(S.st.settings.keybinds);
  $("#btnSync").classList.toggle("on", Boolean(S.st.settings?.syncAntigravity));
  for (const [tid, phase] of S.thinking) if (!phase) S.thinking.delete(tid);
  const wasBusy = threadIsBusy(S.threadId);
  syncBusyFrom(st.queenBusy, busySince); // below the look and the layout, right above the one redraw
  renderSidebar();
  renderChat();
  if (threadIsBusy(S.threadId) !== wasBusy) renderQueue(); // its "Stopped" line depends on it
  renderProtocol();
  renderWave();
  renderBees();
  renderStudio();
  renderKpis();
  renderSetupBar();
  if (sidePreview.mode === "thread" && !isDeptPeek(sidePreview.threadId)) { // keep a split-out thread live (or close it when that thread was deleted)
    const t = S.st.threads.find((x) => x.id === sidePreview.threadId);
    if (t) splitThread(t, { focus: false }); else sidePreview.close();
  }
  board.setWorkers(S.st.workers);
  board.setCouncil(S.st.settings?.council);
  contextWidget.refreshSoon();
  if (S.notesProject !== (currentProjectId() || null)) loadNotes(); // v2.3 CTX-02: follows the open chat's project
  mediaStudio?.contextChanged();
  return true; // v1.2.26 audit R4: applied (false / undefined = offline or deferred until a divider drag ends)
}
/** v1.2.26 audit R4: after an SSE reconnect the `queen_busy` / `orchestrator done` / `queue` events sent during the gap
 *  are lost, and S.busy / S.thinking were only ever updated by those events - so a stream drop mid-turn left the Stop
 *  button, the "Queen Bee is still working" guard and the thinking dots stuck until a restart. The fresh /api/state
 *  (`queenBusy` = threads with a live Queen / Direct turn) is authoritative here: refreshState() has just put it into
 *  S.busy / S.thinking (syncBusyFrom), so only the lost "queen_idle" and the open thread's queue chips are left. */
function resyncAfterReconnect() {
  if (!Array.isArray(S.st?.queenBusy)) return false;
  // v2.6.2: a busy thread whose bees work without a Queen / Direct run is not thinking (the "queen_idle" event was lost)
  const working = (S.st.workers || []).filter((w) => w?.status === "working");
  const isQueen = (w) => w.role === "queen" || w.role === "direct";
  const beesOnly = (tid) => working.some((w) => w.threadId === tid) && !working.some((w) => w.threadId === tid && isQueen(w));
  for (const tid of [...S.thinking.keys()]) if (beesOnly(tid) && (thinkSeen.get(tid) || 0) <= busyFloor) clearThinking(tid);
  renderChat();
  renderProtocol();
  renderStopButton();
  loadQueue(S.threadId);
  return true;
}
/** refresh: "" = as cached, "discovery" = rescan the installed CLIs. */
async function refreshProviders(refresh = "") {
  let prov; try { prov = await api(`/api/providers${refresh ? `?refresh=${refresh}` : ""}`); } catch { return; }
  if (isResizing()) {
    idleWork.set("providers", () => refreshProviders());
    return;
  } // v1.2.13: render after the divider drag
  S.prov = prov;
  renderCharts();
  renderModels();
  renderKpis();
  renderSetupBar();
  if (dock.isVisible("terminal")) renderTermBar();
}
async function refreshAll() {
  await refreshState();
  await refreshProviders();
}
let stateTimer = 0;
const refreshSoon = () => { clearTimeout(stateTimer); stateTimer = setTimeout(() => whenIdle("state", refreshState), 120); };
let provTimer = 0;
const providersSoon = () => { clearTimeout(provTimer); provTimer = setTimeout(() => whenIdle("providers", () => refreshProviders()), 300); };

// ==== Live events — browser approval cards, then every event the server pushes ====
let schedT = 0;
/** v2.3 (BRW-04): one inline approval card (rendered in the chat list; never a separate surface over the Browser). */
const AB_KIND = { origin: ["🌐", "Use your Browser on a new site"], password: ["🔑", "Password / sign-in / credential action"], download: ["⬇", "Download a file"], purchase: ["💳", "Checkout / payment / purchase"] };
/**
 * v2.4.4 approval scopes: [decision, label, primary?] per kind. Origin / download can be remembered (revocable in
 * Settings › Safety); password / purchase ONLY ever offer "Allow once" / "Deny".
 */
const AB_BUTTONS = {
  origin: [["allow_once", "Allow once"], ["allow_site", "Allow this site", true], ["allow_always", "Allow always (all sites)"], ["deny", "Deny"]],
  download: [["allow_once", "Allow once", true], ["allow_site", "Allow downloads on this site"], ["allow_always", "Allow downloads always"], ["deny", "Deny"]],
  password: [["allow_once", "Allow once", true], ["deny", "Deny"]],
  purchase: [["allow_once", "Allow once", true], ["deny", "Deny"]],
};
const AB_DECISION_TOAST = { allow_once: "Allowed once", allow_site: "Allowed for this site", allow_always: "Allowed always (change in Settings › Safety)", deny: "Denied" };
function browserApprovalCardHtml(c) {
  const k = AB_KIND[c.kind] ? c.kind : "purchase"; // an unknown kind gets the strictest card (once / deny)
  const [ico, kind] = AB_KIND[k];
  const id = esc(c.approvalId);
  const btns = AB_BUTTONS[k].map(([d, label, primary]) => `<button type="button" class="btn sm ${primary ? "primary" : "ghost"}" data-ab-id="${id}" data-ab-decision="${d}">${esc(label)}</button>`).join("");
  return `<div class="msg perm-row ab-row"><section class="perm-card ab-card" role="group" aria-label="${esc(kind)} request"><div class="perm-head"><span class="perm-ico" aria-hidden="true">${ico}</span><span class="perm-kind">${esc(kind)}</span><span class="perm-label">${esc(c.origin || "")}</span></div>${c.detail ? `<p class="perm-detail">${esc(c.detail)}</p>` : ""}<div class="perm-actions">${btns}</div></section></div>`;
}
/**
 * v2.4.1 "Watch Agent": a compact pill right above the chat box while an agent drives a background agent-… Browser tab on
 * this thread. Only the main window (the native Browser host) shows it; it never moves the Browser by itself. The row
 * is in-flow above #composerBox and only re-renders when the shown tab / page changes (no layout churn, GPU-09/10).
 */
function renderWatchAgent() {
  const row = $("#watchAgentRow");
  if (!row) return;
  const info = browserPanel.hostsNativeBrowser ? S.watchAgent.current(S.threadId) : null;
  const key = info ? `${info.tabId}|${info.url}|${info.label}` : "";
  if (row.dataset.key === key) return;
  row.dataset.key = key;
  row.innerHTML = info ? watchAgentHtml(info, esc) : "";
  row.hidden = !info;
}
/** v2.4.1: surface the Browser (docked pane stays where it is) and switch it to that exact live agent tab. */
function watchAgentTab(tabId) {
  if (!browserPanel.hasAgentTab(tabId)) {
    if (S.watchAgent.tabClosed(tabId)) renderWatchAgent();
    toast("That agent tab is no longer open in the Browser", { ms: 2400 });
    return false;
  }
  if (dock.isPopped("browser")) redockBrowserForMain();
  else if (!dock.isVisible("browser")) setTab("browser");
  return browserPanel.showAgentTab(tabId);
}
/** v2.3 (BRW-03): run an agent request on this window's native Browser and post the answer (or the honest error) back. */
function answerAgentBrowser(d) {
  if (!d?.requestId || !browserPanel.hostsNativeBrowser) return;
  const reply = (body) => api("/api/browser/agent-result", { requestId: d.requestId, ...body }).catch(() => { /* the server timed the request out */ });
  Promise.resolve().then(() => browserPanel.handleAgentRequest(d))
    .then((result) => reply({ ok: true, result }), (err) => reply({ ok: false, error: String(err?.message || err || "Browser error").slice(0, 500) }));
}
function connect() {
  // v2.3: the main window that hosts the native signed-in Browser marks its stream so agent requests reach only it
  const es = new EventSource(withToken(browserPanel.hostsNativeBrowser ? "/api/events?host=native-browser" : "/api/events"));
  const on = (t, fn) => es.addEventListener(t, (ev) => {
    let d = null;
    try { d = JSON.parse(ev.data).data; } catch { return; }
    fn(d);
  });
  // v1.2.26 audit R4: every hello after the first one is a reconnect -> re-sync the state the lost events carried
  let hellos = 0;
  on("hello", async () => { S.browserApprovals.clear(); const reconnect = hellos++ > 0; const applied = await refreshState(); if (reconnect && applied) resyncAfterReconnect(); if (reconnect) workTimersUi.load(); await refreshProviders(); });
  ["approval", "worker", "thread", "project", "settings", "safety", "runs"].forEach((t) => on(t, () => refreshSoon()));
  // v1.2.13: a new message is drawn the moment its event arrives (the event already carries the whole message); the
  // full state download that used to gate it now only follows in the background.
  on("message", (m) => {
    if (insertLiveMessage(S.st?.messages, m)) {
      whenIdle("live", () => { if (m.threadId === S.threadId) renderChat(); else renderChatPanes(); });
      // v1.3.29: a reply landing in a chat that is not on screen marks it unread (main window decides once for all windows)
      if (!POPOUT && shouldMarkUnread(m, { threads: S.st?.threads, ...unreadView() })) setThreadUnread(m.threadId, true);
    }
    refreshSoon();
  });
  on("message_meta", (d) => { const q = d?.meta?.questions; if (q && isOldChoice(d.threadId, d.id, q)) return; if (q && q.status !== "pending") rememberChoice(d.threadId, d.id, q); if (applyMessageMeta(S.st?.messages, d)) whenIdle("live", () => { if (d.threadId === S.threadId) { renderChat(); renderQueue(); } else renderChatPanes(); }); }); // v1.2.15 permission / v1.2.24 choice card resolved
  // v1.2.22: a model's prompt opened a page in the built-in browser -> refresh the Browser toolbar + a quick toast
  on("browser_opened", (d) => { browserPanel.noteOpened(d); toast(`🌐 Opened ${d?.url || d?.title || "a page"} in the built-in Browser`, { ms: 2400 }); });
  // v2.3 (BRW-03/04): agent browsing runs on the ONE signed-in native Browser; approvals are inline chat cards
  on("agent_browser_request", (d) => answerAgentBrowser(d));
  on("agent_tab_release", (d) => { try { browserPanel.releaseAgentTab(d?.tabId); } catch (e) { console.warn("[browser] agent tab release", e); } }); // v2.4.2 (BRW-07)
  on("agent_browser_approval", (c) => {
    if (!c?.approvalId) return;
    S.browserApprovals.set(c.approvalId, c);
    renderChat();
    if (!POPOUT)
      toast(`${(AB_KIND[c.kind] || AB_KIND.origin)[0]} ${c.label || "A bee"} is waiting for your OK in chat`, { ms: 3200 });
  });
  on("agent_browser_approval_resolved", (d) => { if (S.browserApprovals.delete(d?.approvalId)) renderChat(); });
  on("agent_browser_active", (d) => { if (S.watchAgent.apply(d)) renderWatchAgent(); }); // v2.4.1 Watch Agent pill
  on("worker", (w) => notifyWorker(w)); // v1.2.3 Wave 2: quiet desktop notification while hidden / in the tray
  on("approval", (d) => notifyApproval(d));
  on("discovery", () => providersSoon());
  // v1.2.28: another window clicked "Update Models". v2.5.0: a refreshed catalog hot-swaps every model picker at once
  // (zero restart) and announces new models in ONE deduplicated toast; Settings › CLI & Model Updates re-reads itself.
  on("models", (d) => {
    refreshSoon(); providersSoon();
    try { window.dispatchEvent(new CustomEvent("hmd:models", { detail: d })); } catch { /* ignore */ }
    const text = POPOUT ? "" : newModelsToast(d?.notices, announcedModelNotices);
    if (text) toast(text, { ms: 5200 });
  });
  on("cli_plugins", (d) => { try { window.dispatchEvent(new CustomEvent("hmd:cliPlugins", { detail: d })); } catch { /* ignore */ } }); // v2.5.0 store freshness
  on("providers", () => providersSoon()); // v1.2.22: live sign-in changes (auth error at runtime, Recheck, terminal exit)
  on("extensions", () => loadExtensions());
  on("scheduled_update", () => { clearTimeout(schedT); schedT = setTimeout(() => scheduled.refresh(), 150); });
  on("voice", () => voice.refresh());
  // v1.2.34 offline voice model progress: Settings › Voice listens for live badges; the voice bar re-reads which
  // engines are ready only once nothing is downloading (progress events arrive ~4 times a second).
  on("voiceModels", (d) => {
    try { window.dispatchEvent(new CustomEvent("hmd:voiceModels", { detail: d })); } catch { /* ignore */ }
    if (!(d?.models || []).some((x) => x.state === "downloading" || x.state === "extracting" || x.state === "queued")) voice.refresh();
  });
  on("settings", () => voice.refresh());
  on("tool_cooldowns", (d) => toolCooldowns.update(d)); // v2.8.4
  on("quick_launch", () => quickLaunch?.load()); // v1.2.34: also when Queen Bee added a shortcut
  on("protocol", (d) => {
    if (S.st) S.st.protocol = d.protocol;
    renderProtocol();
    renderKpis();
    refreshSoon();
  });
  ["priority", "telemetry", "quota_reset", "telemetry_rate_limit"].forEach((t) => on(t, () => providersSoon()));
  on("orchestrator", (d) => {
    if (d?.phase === "guard_wait") toast(`Held back: ${d.reason}`, { ms: 4000 });
    if (!d?.threadId) return;
    // v2.6.2 (WRK-22): "queen_idle" = her reply is posted and bees carry on; the next "queen" / "review" event shows it again
    if (d.phase === "done" || d.phase === "queen_idle") clearThinking(d.threadId); else if (d.direct === true || d.phase === "direct") noteThinking(d.threadId, "direct"); else if (["start", "queen", "review"].includes(d.phase)) { if (d.phase === "review" && S.thinking.get(d.threadId) !== "review") S.activity.delete(d.threadId); noteThinking(d.threadId, d.phase === "review" || (d.phase === "queen" && S.thinking.get(d.threadId) === "review") ? "review" : "queen"); } // the "queen" event of the review's own run keeps "reviewing"
    if (S.thinking.has(d.threadId) && !S.thinkingSince.has(d.threadId)) S.thinkingSince.set(d.threadId, Date.now());
    if (d.threadId === S.threadId) renderChat(); else renderChatPanes();
    renderProtocol();
    renderStopButton();
    if (d.phase === "done") {
      if (S.st?.activeProjectId) loadGit();
      loadPlanned();
    }
  });
  on("worker_event", (d) => {
    const ev = d?.event;
    if (!ev || !d.workerId) return;
    if (d.role !== "queen") beeLive().push(d); // v1.3.10 live line on the running bee card (one write per frame)
    if (d.threadId && headCueForEvent(ev) === "reading") { // v2.4 Wave C3: AI Head "reading" + subtle tool-call pulse
      S.aiHeadToolAt = Date.now();
      S.aiHeadToolThread = d.threadId;
      if (d.threadId === S.threadId) S.aiHead?.pulseTool?.();
    }
    if (d.role !== "queen" && d.activity && Number(d.activity.lastActivityAt) > 0) { // v2.1.7 live idle / stall row
      beeActivity.set(d.workerId, d.activity);
      const at = String(d.activity.lastActivityAt);
      for (const el of $$("[data-bz-idle]")) if (el.dataset.bzIdle === d.workerId && el.dataset.actAt !== at) {
        el.dataset.actAt = at;
        el.classList.remove("stalled");
      }
    }
    if (ev.type === "text" || ev.type === "tool") {
      const add = ev.type === "text" ? ev.text : `\n▸ ${ev.name} ${ev.detail || ""}\n`;
      S.live.set(d.workerId, ((S.live.get(d.workerId) || "") + add).slice(-4000));
      if (studioTab.deptId() && !S.studioLiveT) S.studioLiveT = setTimeout(() => {
        S.studioLiveT = 0;
        whenIdle("studioLive", () => studioTab.render());
      }, 400); // v2.6.0 live log of the open room
      // v1.2.13: Queen / Direct activity feeds the thinking indicator's live line; Queen events never re-render the chat
      if (d.role === "queen" || d.role === "direct") {
        const act = activityLabel(ev);
        if (act && d.threadId) {
          S.activity.set(d.threadId, act);
          tickTyping();
        }
      }
      if (d.role !== "queen" && d.threadId === S.threadId) { clearTimeout(S.liveT); S.liveT = setTimeout(() => whenIdle("live", () => renderChat()), 200); }
    }
  });
  on("update_progress", (d) => { if (!POPOUT) updateUi.progress(d); }); // v1.2.34 one-click update
  on("update_pending", (d) => {
    if (!POPOUT) updateUi.pending(d);
  }); // v2.1.4 waiting for working bees (Restart now / Cancel)
  on("update_resumed", (d) => {
    if (!POPOUT && d?.resumed?.length)
      toast(`Updated — resumed work in ${d.resumed.length} chat${d.resumed.length === 1 ? "" : "s"}`, { ms: 3200 });
  });
  on("update_status", (d) => { if (!POPOUT) renderUpdatePill(d); }); // v1.3.5 live SSE push when a new release lands
  // v2.6.0 Hive Studio
  on("studio_update", (d) => { if (!d?.projectId || !S.st) return; if (d.projectId === studioCtx().projectId) pivotCard.load(); (S.st.studioSummary ||= {})[d.projectId] = d.summary || null; const p = (S.st.projects || []).find((x) => x.id === d.projectId); if (p && d.summary && p.studio && p.studio.enabled !== d.summary.enabled) refreshSoon(); studioChanged(d.projectId); refreshPeek(); });
  on("pollen_update", (d) => { if (d?.projectId === studioCtx().projectId) studioTab.onPollen(d); });
  on("honey_climb_update", (d) => applyStudioRun("climb", d));
  on("ever_buzz_update", (d) => applyStudioRun("everBuzz", d));
  on("council_update", (d) => { if (studioTab.council.apply(d)) studioTab.render(); });
  on("media_update", (d) => mediaStudio?.onUpdate(d)); // v2.11.0 Media Studio
  on("media_connections", () => mediaStudio?.onUpdate(null));
  on("message", (m) => mediaStudio?.onReply(m)); // the Queen's draft shots can be imported there
  on("planned", () => loadPlanned());
  on("plan_run", (d) => {
    if (d?.projectId && d.projectId === S.planned?.projectId) loadPlanned();
  }); // v2.3 WRK-12 Start tooltip / state
  // v1.2.29 Start / Stop Work timers: live strip updates + a toast and desktop notification when one fires
  on("workTimers", (d) => workTimersUi.setView(d));
  on("work_timer_fired", (d) => {
    const msg = String(d?.message || "Work timer fired");
    toast(msg, { ms: 5200, error: d?.kind === "stop" && d?.mode === "end_now" });
    desktopNotify(d?.kind === "stop" ? "Stop Work timer" : "Start Work timer", msg.slice(0, 200));
    workTimersUi.fired(d);
    refreshSoon();
  });
  // v1.2.5 Wave 3: a turn checkpoint / worktree merge or discard / commit changed what the Diffs panel shows
  ["checkpoint", "worktrees", "git"].forEach((t) => on(t, () => {
    refreshSoon();
    if (dock.isVisible("diffs")) loadDiffs(); else if (S.st?.activeProjectId) loadGit();
  }));
  // v1.2.2: compaction rewrote a thread / context setting changed / notes.md relay / subtle notices
  on("state", () => refreshSoon());
  // v1.2.8 Live Folder Sync: new / updated imported chats (smart chat diff keeps the open chat and its charts steady)
  on("sync", (d) => { refreshSoon(); try { window.dispatchEvent(new CustomEvent("hmd-sync", { detail: d })); } catch { /* old webview */ } });
  on("context", () => contextWidget.refreshSoon());
  // v1.2.5 one Queen turn per thread: busy state + that thread's queued messages
  on("queen_busy", (d) => {
    if (!d?.threadId) return;
    const wasThinking = !d.busy && S.thinking.has(d.threadId);
    if (wasThinking) clearThinking(d.threadId);
    setThreadBusy(d.threadId, d.busy);
    if (wasThinking && !busyOff.has(d.threadId)) redrawBusy(d.threadId); // otherwise the redraw follows when it settles
  });
  on("queue", (d) => {
    if (!d?.threadId) return;
    S.queue.set(d.threadId, d.items || []);
    if (d.held) S.held.add(d.threadId); else S.held.delete(d.threadId);
    if (d.pausedBy) S.pausedBy.set(d.threadId, d.pausedBy); else S.pausedBy.delete(d.threadId);
    setThreadBusy(d.threadId, d.busy);
    if (d.threadId === S.threadId) renderQueue();
    renderProtocol();
  });
  on("notes", () => loadNotes());
  on("notice", (d) => { if (d?.text && (!d.threadId || d.threadId === S.threadId)) toast(d.text, { ms: 2600 }); });
  on("metrics", async (d) => {
    if (!d) return;
    // Keep every open window in sync with the server-side ON / OFF state (toggled here or in another window).
    if (typeof d.enabled === "boolean" && d.enabled !== Boolean(S.st?.metricsEnabled)) {
      if (S.st) S.st.metricsEnabled = d.enabled;
      if (d.enabled) { try { applyMetrics(await api("/api/metrics")); } catch { applyMetrics({ enabled: true }); } } else applyMetrics({ enabled: false });
    }
    if (d.sample && S.st?.metricsEnabled) { metricsWidget.push(d.sample, { draw: false }); whenIdle("metrics", () => { metricsWidget.redraw(); renderKpis(); }); }
  });
  on("terminal", (d) => {
    if (!d) return;
    if (d.stream === "stdout" || d.stream === "stderr") {
      if (!S.term.session || d.id === S.term.session.id) termAppend(d.data, d.stream === "stderr" ? "err" : "");
    } else if (d.stream === "start") {
      S.term.session = d.session;
      renderTermBar();
    } else if (d.stream === "exit") {
      if (S.term.session?.id === d.id) {
        S.term.session = { ...S.term.session, running: false, exitCode: d.code };
        termAppend(`\n[session ended${d.code != null ? ` · exit ${d.code}` : ""}]\n`, "sys");
        renderTermBar();
      }
    }
  });
  on("sync_end_now", (d) => toast(`Antigravity END NOW — stopped ${d?.killed?.length || 0} Desktop worker(s)`, { error: true, ms: 5000 }));
  on("error", (d) => {
    if (d?.error) toast(d.error, { error: true });
    if (d?.threadId) {
      clearThinking(d.threadId);
      renderChat();
    }
  });
}

// ==== Desktop shell — first look, tray, window effects and notifications ====
// ---- zero-flash bootstrap: server/index.mjs puts the saved look + layout into index.html (public UI settings only)
function readBootstrap() { try { const el = document.getElementById("hmdBootstrap"); return el ? JSON.parse(el.textContent || "null") : null; } catch { return null; } }
function applyBootstrap() {
  const b = readBootstrap();
  if (!b || typeof b !== "object") return;
  applyStyle(b.style, b.palette);
  if (b.appearance) {
    appearance = withDefaults(b.appearance);
    applyAppearance(appearance);
    if (ALLOW_SEASONS && isSeason(appearance.season) && appearance.season !== seasons.mode)
      seasons.set(appearance.season);
  }
  if (b.layout && !POPOUT && !S.layout) {
    S.layout = migrateLayout(b.layout);
    checkAspect({ initial: true });
  }
}

// ---- desktop shell bridge (Tauri IPC): exit, close to tray, start with Windows, Mica / Acrylic, notifications
// (shellIpc / IN_SHELL / shellInvoke are declared at the very top of this module — see "boot environment" — so no
//  top-level code can ever reach them in their temporal dead zone.)
/** True exit: the shell stops the Node backend + every worker and quits (code 0); a browser tab just closes. */
async function quitApp() {
  if (IN_SHELL) { try { await shellInvoke("win_quit"); return; } catch (e) { toast(`Exit: ${e}`, { error: true }); } }
  try { window.close(); } catch { /* not closable */ }
  toast("Close this browser tab to leave (stop the server from its console)", { ms: 2600 });
}
const shellSent = {};
function syncShellFlags(st) {
  if (!IN_SHELL || POPOUT || !st) return;
  const ctt = st.closeToTray !== false;
  if (shellSent.closeToTray !== ctt) { shellSent.closeToTray = ctt; shellInvoke("win_set_close_to_tray", { enabled: ctt }).catch(() => {}); }
}
/** v1.2.24: spark the system tray icon with electric blue-white lightning whenever Queen Bee or any bee is running. */
function syncTrayBusy() {
  if (!IN_SHELL || POPOUT) return;
  const working = (S.st?.workers || []).filter((w) => w.status === "working");
  const bees = working.filter((w) => w.role !== "queen").length;
  const busy = working.length > 0 || S.thinking.size > 0 || S.busy.size > 0 || Boolean(S.st?.activeRuns?.length);
  const detail = !busy ? "" : bees > 0 ? `${bees} ${bees === 1 ? "bee" : "bees"} buzzing` : "Queen Bee working";
  const key = `${busy ? "1" : "0"}|${detail}`;
  if (shellSent.trayBusy === key) return;
  shellSent.trayBusy = key;
  shellInvoke("win_set_tray_busy", { busy, detail }).catch(() => {});
}
/** Settings › Window, Tray & Startup switches: saved in state.json + pushed live to the shell. */
async function setWindowFlag(key, on) {
  if (key === "startWithWindows" && IN_SHELL) {
    try { await shellInvoke("win_set_start_with_windows", { enabled: Boolean(on) }); } catch (e) { toast(`Start with Windows: ${e}`, { error: true }); return false; }
  }
  try {
    const s = await api("/api/settings", { [key]: Boolean(on) });
    if (S.st) S.st.settings = s;
    syncShellFlags(s);
    return true;
  } catch (e) {
    toast(e.message, { error: true });
    return false;
  }
}
function applyWindowEffect(effect = "none", { quiet = false } = {}) {
  if (!IN_SHELL) return;
  if (shellSent.effect === effect) return;
  shellSent.effect = effect;
  shellInvoke("win_set_window_effect", { effect }).then((ok) => {
    document.body.classList.toggle("win-effect-live", Boolean(ok) && effect !== "none");
    if (!ok && effect !== "none" && !quiet)
      toast("Mica / Acrylic needs Windows 11 — the solid background stays", { ms: 2600 });
  }).catch(() => document.body.classList.remove("win-effect-live"));
}
const NOTIFIED_MAX = 500;
const notified = new Set();
function markNotified(key) {
  if (notified.has(key)) return false;
  if (notified.size >= NOTIFIED_MAX) notified.delete(notified.values().next().value);
  notified.add(key);
  return true;
}
function webNotify(title, body) {
  if (typeof Notification !== "function") return;
  const show = () => { try { const n = new Notification(title, { body, tag: `hmd-${title}`, silent: true }); n.onclick = () => { window.focus(); n.close(); }; } catch { /* blocked */ } };
  if (Notification.permission === "granted") show();
  else if (Notification.permission === "default")
    Notification.requestPermission().then((p) => { if (p === "granted") show(); }).catch(() => {});
}
/** Quiet desktop notification, only while Hivemind is hidden in the tray / minimized / not focused. */
function desktopNotify(title, body) {
  if (POPOUT || S.st?.settings?.trayNotifications === false) return;
  if (!document.hidden && document.hasFocus()) return;
  if (IN_SHELL) shellInvoke("win_notify", { title, body }).catch(() => webNotify(title, body)); else webNotify(title, body);
}
function notifyWorker(w) {
  if (!w?.id || w.role === "queen" || !["done", "failed"].includes(w.status)) return;
  const key = `${w.id}:${w.status}`;
  if (!markNotified(key)) return;
  const who = `${beeDisplayName(w)}${w.providerId ? ` (${longName(w.providerId)})` : ""}`;
  desktopNotify(w.status === "done" ? `${who} finished` : `${who} failed`, String(w.task || w.error || "Open Hivemind Desktop for details").replace(/\s+/g, " ").slice(0, 200));
}
function notifyApproval(d) {
  if (!d?.threadId || !d.pendingApproval) return;
  const key = `approval:${d.pendingApproval.id || d.threadId}`;
  if (!markNotified(key)) return;
  const t = S.st?.threads?.find((x) => x.id === d.threadId);
  desktopNotify("Permission approval needed", `Queen Bee is waiting for your approval${t ? ` in '${t.title}'` : ""}`.slice(0, 200));
}

// ==== Shortcuts, pane zoom, auto-hide and the layout editor ====
// ---- Keybinds (Settings › Keybinds): live key map + dock gestures, saved debounced to settings.keybinds
let keybindRows = defaultKeybinds();
let keymap = buildKeymap(keybindRows);
let keybindSaveT = 0;
function applyKeybinds(rows) {
  keybindRows = migrateKeybinds(rows);
  keymap = buildKeymap(keybindRows);
  dock.setGestures({ divider: keymap.divider, pane: keymap.pane });
  setGrammarTip(shortcutFor(keybindRows, "hive.fixGrammar"));
}
function setKeybinds(rows) {
  applyKeybinds(rows);
  clearTimeout(keybindSaveT);
  keybindSaveT = setTimeout(async () => {
    try { const s = await api("/api/settings", { keybinds: keybindRows }); if (S.st) S.st.settings = s; } catch (e) { toast(`Keybinds not saved: ${e.message}`, { error: true }); }
    keybindSaveT = 0;
  }, 300);
}
applyKeybinds(keybindRows);
/** v1.3.0: every key combination Hivemind itself uses right now (the built-in Browser leaves them alone). */
function getBlockedCombos() { return new Set(keymap.keys.keys()); }
// hovered / focused pane: target of per-pane zoom and "Dock focused pane closed"
let hoverPane = null;
$("#dock").addEventListener("pointermove", (e) => {
  const p = e.target.closest?.(".dock-pane");
  if (p) hoverPane = p;
}, { passive: true });
$("#dock").addEventListener("pointerleave", () => { hoverPane = null; });
function targetPane() {
  if (hoverPane?.isConnected) return hoverPane;
  const f = document.activeElement?.closest?.(".dock-pane");
  return f && $("#dock").contains(f) ? f : null;
}
const POPOUT_KEYS = new Set(["nav.zoomIn", "nav.zoomOut", "nav.zoomReset", "hive.quit"]);
const MODAL_KEYS = new Set(["layout.emergencyReset", "hive.quit", "nav.quickSearch"]);
function cycleTab(dir) {
  const ids = [...$$("#tabs .tab")].filter((b) => !b.hidden).map((b) => b.dataset.tab);
  if (!ids.length) return;
  const i = Math.max(0, ids.indexOf(S.tab));
  setTab(ids[(i + dir + ids.length) % ids.length]);
}
/** Ctrl+Alt+1..6: show / dock one of the side panels (re-opened when it was closed). */
function togglePanelSlot(id) {
  const st = dock.paneState(id);
  if (!st.inTree) return layoutActions.reopen(id);
  if (st.closed) return dock.openPanel(id);
  if (st.collapsed) return dock.collapse(id, false);
  if (!dock.isVisible(id)) return dock.activate(id);
  return dock.dockPanel(id);
}
function showPanel(id) {
  if (STAGE_PANELS.includes(id)) return setTab(id);
  const st = dock.paneState(id);
  if (st.inTree && st.closed) return dock.openPanel(id);
  if (st.collapsed) return dock.collapse(id, false);
  return dock.activate(id);
}
function runKeyAction(id) {
  const a = ACTION_BY_ID[id];
  switch (id) {
    case "layout.editor": return toggleLayoutEditor();
    case "layout.emergencyReset": return emergencyLayoutReset();
    case "layout.dockPane": { const pane = targetPane(); if (!pane) { toast("Hover a pane first", { ms: 1400 }); return false; } return dock.runAction("dockClosed", { pane }); }
    case "layout.undo": return dock.canUndo() ? dock.undo() : toast("Nothing to undo", { ms: 1200 });
    case "layout.mirror": return dock.apply({ kind: "mirror" });
    case "layout.lock": return setLocked(!layoutNow().locked);
    case "nav.quickSearch": return quickSearch.toggle();
    case "nav.cycleTabs": return cycleTab(1);
    case "nav.cycleTabsBack": return cycleTab(-1);
    case "nav.zoomIn": return zoomPane(1);
    case "nav.zoomOut": return zoomPane(-1);
    case "nav.zoomReset": return zoomPane(0);
    case "nav.newThread": return $("#addThread").click();
    case "nav.settings": return settings.open("appearance");
    case "hive.startPause": return $("#btnStartPause").click();
    case "hive.fullTilt": return setProtocol("full_tilt");
    case "hive.normal": return setProtocol("normal");
    case "hive.windDown": return setProtocol("wind_down");
    case "hive.voice": return voice.toggle();
    case "hive.fixGrammar": return triggerGrammarFix();
    case "hive.metrics": return $("#btnMetrics").click();
    case "studio.toggle": return toggleStudio();
    case "hive.quit": return quitApp();
    default: return a?.panel ? togglePanelSlot(a.panel) : false;
  }
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && layoutEditor && $("#modalBack").hidden && !quickSearch.isOpen) {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeLayoutEditor(false);
    return;
  }
  if (e.defaultPrevented || keybindRecorder.active || e.isComposing) return;
  if (isAltGrTyping(e, document.activeElement)) return; // AltGr (= Ctrl+Alt on Windows) is typing, never a shortcut
  const combo = comboFromKeyEvent(e); if (!combo) return;
  let id = keymap.keys.get(combo);
  if (!id && e.shiftKey && combo.endsWith("+="))
    id = keymap.keys.get(combo.replace("Shift+", "")); // Ctrl+Shift+= ("+") zooms like Ctrl+=
  if (!id) return;
  const a = ACTION_BY_ID[id];
  if (e.repeat && !id.startsWith("nav.zoom")) return;
  if (a.text === false && isTypingTarget(document.activeElement)) return; // Ctrl+Z stays text undo in a text field
  if ((!$("#modalBack").hidden || quickSearch.isOpen) && !MODAL_KEYS.has(id)) return;
  if (ctxMenu.isOpen || (POPOUT && !POPOUT_KEYS.has(id))) return;
  e.preventDefault();
  e.stopPropagation();
  try { runKeyAction(id); } catch (err) { failToast(err); }
});

// ---- per-pane zoom: Ctrl+wheel / Ctrl+= / Ctrl+- / Ctrl+0 on the hovered (or focused) pane, saved per pane
const ZOOM_KEY = "hmd_pane_zoom"; const ZOOM = { min: 50, max: 200, step: 10 };
// v1.3.35: a saved zoom is a finite percentage inside ZOOM.min..max (anything else from localStorage falls back to 100)
const cleanZoom = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= ZOOM.min && n <= ZOOM.max ? Math.round(n) : 100;
};
let paneZoom = (() => { try { const o = JSON.parse(localStorage.getItem(ZOOM_KEY) || "{}"); const out = {}; if (o && typeof o === "object" && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) { const z = cleanZoom(v); if (z !== 100) out[k] = z; } return out; } catch { return {}; } })();
function applyZoom(id) {
  const el = dock.panelElement(id);
  if (!el) return;
  const z = cleanZoom(paneZoom[id]);
  el.style.zoom = z === 100 ? "" : String(z / 100);
  el.dataset.zoomed = z === 100 ? "" : String(z);
}
function zoomPane(dir, pane = targetPane()) {
  const id = pane?.dataset.active;
  if (!id) {
    toast("Hover a pane to zoom it (Ctrl+wheel works too)", { ms: 1600 });
    return false;
  }
  const cur = cleanZoom(paneZoom[id]);
  const next = dir === 0 ? 100 : Math.max(ZOOM.min, Math.min(ZOOM.max, cur + dir * ZOOM.step));
  if (next === 100) delete paneZoom[id]; else paneZoom[id] = next;
  try { localStorage.setItem(ZOOM_KEY, JSON.stringify(paneZoom)); } catch { /* storage blocked */ }
  applyZoom(id);
  let chip = pane.querySelector(".pane-zoom-chip");
  if (!chip) {
    chip = document.createElement("div");
    chip.className = "pane-zoom-chip";
    chip.setAttribute("role", "status");
    pane.appendChild(chip);
  }
  chip.textContent = `${next}%`;
  chip.classList.add("on");
  clearTimeout(chip._t);
  chip._t = setTimeout(() => chip.classList.remove("on"), 900);
  return true;
}
function resetPaneZoom() { const ids = Object.keys(paneZoom); paneZoom = {}; try { localStorage.removeItem(ZOOM_KEY); } catch { /* storage blocked */ } ids.forEach(applyZoom); toast("Pane zoom reset", { ms: 1400 }); }
{
  let acc = 0;
  $("#dock").addEventListener("wheel", (e) => {
    if (!e.ctrlKey || e.altKey) return;
    const pane = e.target.closest?.(".dock-pane"); if (!pane || pane.classList.contains("dock-strip")) return;
    e.preventDefault(); // never the WebView's page zoom
    acc += e.deltaY;
    if (Math.abs(acc) < 40) return;
    zoomPane(acc < 0 ? 1 : -1, pane);
    acc = 0;
  }, { passive: false });
}
function afterDockRender() {
  for (const id of Object.keys(paneZoom)) applyZoom(id);
  // v1.2.5: a profile switch / undo that brings the Metrics panel back while metrics are OFF hides it again
  if (!POPOUT && S.st && !S.st.metricsEnabled && dock.hasPanel("metrics"))
    queueMicrotask(() => { if (!S.st.metricsEnabled && dock.hasPanel("metrics")) syncMetricsPanel(false); });
  else syncMetricsBtn();
  if (layoutEditor) requestAnimationFrame(drawEditorCards);
  autoHide?.apply();
  quickLaunch?.place(); // v1.2.34: the dock rebuilt its columns and panes
  browserPanel.syncBounds();
  dockDensity?.schedule(); // fresh pane bodies: re-pick each right-dock panel's density
}

// ---- v1.2.34 Auto-hide + Quick Launch (not in pop-out windows)
const afterLayoutShift = () => {
  dockDensity?.schedule();
  browserPanel.syncBounds();
  requestAnimationFrame(() => browserPanel.syncBounds());
};
if (!POPOUT) {
  topBarAutoHide = createTopBarAutoHide($(".topbar"), {
    isMenuOpen: () => ctxMenu.isOpen,
    isBrowserMode: () => browserPanel.isActive(),
    isHeld: () => browserPanel.isTopBarStackedHovered(),
    onChange: (on) => {
      browserPanel.syncTopBarStack(on, $(".topbar")?.offsetHeight || 38);
      afterLayoutShift();
    },
    onLayout: afterLayoutShift,
    zoomOf: () => cssZoom($("#appRoot")),
  });
  autoHide = createAutoHide($("#dock"), {
    isMenuOpen: () => ctxMenu.isOpen,
    isHeld: (host) => browserPanel.holds(host),
    isBrowserMode: () => browserPanel.isActive(),
    isChatMode: () => S.tab === "chat" && dock.isVisible("chat"), // v1.3.12: only the Chat tab uses the old cursor-zone sidebar hover
    titleOf: (id) => PANEL_TITLES[id] || chatPaneTitle(id),
    keep: ["chat"],
    syncFlex: () => dock.syncCellFlex(),
    onLayout: afterLayoutShift,
  });
  $("#dock").addEventListener("hmd-autohide", () => afterLayoutShift());
  quickLaunch = createQuickLaunch({
    dockWrap: $("#dock").parentElement, api, apiPatch, apiDelete, esc, modal, toast: (t, o) => toast(t, o), initial: readBootstrap()?.quickLaunch,
    confirmBox: (o) => confirmBox({ ...o, danger: false }), isMenuOpen: () => ctxMenu.isOpen,
    isBrowserMode: () => browserPanel.isActive(),
    onLayout: afterLayoutShift, zoomOf: () => cssZoom($("#dock")),
    chatPane: () => document.querySelector('#dock .dock-tab[data-panel="chat"]')?.closest(".dock-pane:not(.dock-strip)") || null,
    pickFolder: IN_SHELL ? (title) => shellInvoke("win_pick_folder", { title }) : null,
  });
  window.addEventListener("focus", () => quickLaunch.load()); // a build finished meanwhile: "newest file" names refresh
}
lensZoom = createLensZoom($("#appRoot"), {
  // v2.3: only a lens on an element that really holds the live Browser stage (the whole app, from the top bar) still
  // needs the still picture; a zoomed Chat / Diffs / … pane leaves the playing page untouched.
  onChange: (scale, el) => {
    browserPanel.setObscured("lens", scale > 1.001 && browserPanel.holdsStage(el || $("#appRoot")));
    browserPanel.syncBounds();
  },
  // Over the Browser pane (its bars / home page): the page's own native optical zoom — never a freeze.
  routeWheel: (deltaY, x, y) => Boolean(document.elementFromPoint(x, y)?.closest?.("#view-browser")) && browserPanel.nativeLensStep(deltaY),
  // Anywhere else: magnify only the pane under the cursor (its .dock-body), clipped by that pane.
  resolveTarget: (x, y) => document.elementFromPoint(x, y)?.closest?.("#dock .dock-pane:not(.dock-strip)")?.querySelector(":scope > .dock-body") || null,
  checkLeftAlt: IN_SHELL ? () => shellInvoke("win_left_alt_held") : null,
  onLeftAltChange: IN_SHELL ? (down) => {
    if (browserPanel.isActive()) shellInvoke("win_sync_left_alt", { down }).catch(() => {});
  } : null,
});
// v2.3 (MNU-07): rich composer popovers stay inside the Chat pane; small notices move into the top bar over a Browser
watchPopoverRoom(document, { zoomOf: (el) => cssZoom(el) || 1 });
if (!POPOUT) createTopNoticeDock({ slot: $("#tbNotices") });

// ---- Alt+L Visual Layout Editor: a card on every pane + a floating toolbar (Snap, Mirror, Default, + Panel, Cancel, Save)
let layoutEditor = null;
function toggleLayoutEditor() { if (layoutEditor) closeLayoutEditor(true); else openLayoutEditor(); }
function openLayoutEditor() {
  if (POPOUT || layoutEditor) return;
  if (settings.isOpen) settings.close();
  const l = layoutNow();
  // The full copy is taken before the lock is opened, so Cancel puts back exactly this.
  layoutEditor = { snapshot: JSON.parse(JSON.stringify(l)), wasLocked: Boolean(l.locked), bar: document.createElement("div") };
  if (l.locked) commitLayout({ ...l, locked: false });
  document.body.classList.add("layout-editing");
  const bar = layoutEditor.bar;
  bar.className = "le-bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Visual Layout Editor");
  document.body.appendChild(bar);
  renderEditorBar();
  drawEditorCards();
  toast("Visual Layout Editor — drag tabs to rearrange, use the pane cards, then Save (Esc cancels)", { ms: 2600 });
}
function renderEditorBar() {
  if (!layoutEditor) return;
  const o = profileOptions(layoutNow());
  layoutEditor.bar.innerHTML = `<b class="le-title">✎ Layout Editor</b><span class="le-prof">${esc(layoutNow().active)}</span>
    <label class="le-snap">Snap <select data-leb-snap>${[0, 1, 2, 5, 10].map((v) => `<option value="${v}" ${v === o.snapPct ? "selected" : ""}>${v ? `${v}%` : "Off"}</option>`).join("")}</select></label>
    <button type="button" data-leb="mirror" data-tip="Mirror left ⇄ right">⇋ Mirror</button><button type="button" data-leb="default" data-tip="Back to this profile's default arrangement">↺ Default</button>
    <span class="le-addwrap"><button type="button" data-leb="add" data-tip="Re-open a closed or docked panel">+ Panel</button><div class="menu le-addmenu" hidden></div></span>
    <span class="le-sp"></span><button type="button" data-leb="cancel">Cancel</button><button type="button" class="primary" data-leb="save">Save</button>`;
  layoutEditor.bar.querySelector("[data-leb-snap]").onchange = (e) => {
    layoutActions.setOpts({ snapPct: Number(e.target.value) });
  };
  layoutEditor.bar.onclick = (e) => {
    const b = e.target.closest("[data-leb], [data-le-add], [data-le-open]");
    if (!b) return;
    const menu = layoutEditor.bar.querySelector(".le-addmenu");
    if (b.dataset.leAdd) {
      menu.hidden = true;
      dock.reopen(b.dataset.leAdd);
      return;
    }
    if (b.dataset.leOpen) {
      menu.hidden = true;
      dock.openPath(JSON.parse(b.dataset.leOpen));
      return;
    }
    const k = b.dataset.leb;
    if (k === "mirror") dock.apply({ kind: "mirror" });
    else if (k === "default") {
      const l = layoutNow();
      commitLayout(isBuiltinProfile(l.active) ? deleteProfile(l, l.active) : saveProfile(l, l.active, builtinTree(DEFAULT_PROFILE)), { profileChange: true });
      renderEditorBar();
    } else if (k === "add") {
      const closed = PANEL_IDS.filter((p) => !hasPanel(dock.tree, p));
      const docked = dock.dockedPanels();
      menu.innerHTML = [...docked.map((d) => `<button type="button" data-le-open="${esc(JSON.stringify(d.path))}">↦ ${esc(d.label)} <span class="muted">docked</span></button>`), ...closed.map((p) => `<button type="button" data-le-add="${p}">+ ${esc(PANEL_TITLES[p])}</button>`)].join("") || '<div class="lm-head">Every panel is open</div>';
      menu.hidden = !menu.hidden;
    } else if (k === "cancel") closeLayoutEditor(false);
    else if (k === "save") closeLayoutEditor(true);
  };
}
function drawEditorCards() {
  if (!layoutEditor) return;
  $$("#dock .le-card").forEach((c) => c.remove());
  for (const pane of $$("#dock .dock-pane[data-active]:not(.dock-strip)")) {
    const id = pane.dataset.active;
    const st = dock.paneState(id);
    const r = pane.getBoundingClientRect();
    const card = document.createElement("div");
    card.className = "le-card";
    card.dataset.lePanel = id;
    card.innerHTML = `<b class="le-name">${esc(PANEL_TITLES[id] || chatPaneTitle(id))}</b><span class="le-size">${Math.round(r.width)} × ${Math.round(r.height)}${paneZoom[id] ? ` · ${cleanZoom(paneZoom[id])}%` : ""}</span>
      <div class="le-acts"><button type="button" data-le="dock" title="Dock closed to an edge tab">Dock</button><button type="button" data-le="collapse" title="Collapse to a slim strip">Collapse</button>${st.canRail ? `<button type="button" data-le="rail" title="Icons only → slim rail → full">Rail</button>` : ""}${isChatPane(id) ? "" : `<button type="button" data-le="pop" title="Pop out into its own window">Popout</button>`}</div>`;
    pane.appendChild(card);
  }
}
$("#dock").addEventListener("click", (e) => {
  const b = e.target.closest(".le-card [data-le]");
  if (!b || !layoutEditor) return;
  e.stopPropagation();
  const id = b.closest(".le-card").dataset.lePanel;
  const k = b.dataset.le;
  if (k === "dock") dock.dockPanel(id);
  else if (k === "collapse") dock.collapse(id, true);
  else if (k === "rail") dock.stepRail(id);
  else if (k === "pop") openPopout(id);
}, true);
function closeLayoutEditor(save) {
  if (!layoutEditor) return;
  const ed = layoutEditor;
  layoutEditor = null;
  ed.bar.remove();
  $$("#dock .le-card").forEach((c) => c.remove());
  document.body.classList.remove("layout-editing");
  if (save) {
    commitLayout({ ...layoutNow(), locked: ed.wasLocked });
    toast(`Layout '${layoutNow().active}' saved`, { ms: 1600 });
  }
  else { commitLayout(ed.snapshot, { profileChange: true }); toast("Layout changes discarded", { ms: 1600 }); }
}
/** Ctrl+Alt+Shift+L: no questions — unlock, re-dock pop-outs and restore the active built-in (or the default) profile. */
function emergencyLayoutReset() {
  if (POPOUT) return;
  if (layoutEditor) {
    const ed = layoutEditor;
    layoutEditor = null;
    ed.bar.remove();
    document.body.classList.remove("layout-editing");
  }
  for (const id of dock.popped()) redock(id, { tell: true });
  const l = layoutNow();
  const name = isBuiltinProfile(l.active) ? l.active : DEFAULT_PROFILE;
  commitLayout(deleteProfile({ ...l, locked: false, active: name }, name), { profileChange: true });
  toast(`Emergency layout reset — '${name}' is back to its default arrangement`, { ms: 2800 });
}

// ==== Quick Search, exports and app updates ====
// ---- Ctrl+K Quick Search: threads (imported chats too), projects, panels, settings tabs
/** v1.2.5: open a Ctrl+K message hit: its thread in the main chat, scrolled to (and briefly highlighting) the message. */
async function jumpToMessage(r) {
  await goToThread(r.threadId);
  await ensureThreadMessages(r.threadId); // v2.4.2 DAT-08
  const msgs = S.st?.messages?.[r.threadId] || [];
  const byId = r.messageId ? msgs.findIndex((m) => m.id === r.messageId) : -1;
  const mi = byId >= 0 ? byId : r.messageIndex;
  requestAnimationFrame(() => {
    const el = $(`#chatList [data-mi="${Number(mi)}"]`);
    if (!el) return;
    stickBottom = false; unpinChat?.(); chatFollow.release();
    el.scrollIntoView({ block: "center" });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (el.isConnected) el.scrollIntoView({ block: "center" });
    })); // v1.2.13: re-aim once neighbours got their real height
    el.classList.add("search-hit");
    setTimeout(() => el.classList.remove("search-hit"), 1800);
  });
}
const quickSearch = createQuickSearch({
  onError: (e) => failToast(e),
  // v1.2.5 full-text: words inside message bodies (GET /api/search, token-protected) after the instant title matches
  search: async (q) => messageResultItems((await api(`/api/search?q=${encodeURIComponent(q)}&limit=30`)).results, (r) => jumpToMessage(r)),
  getItems() {
    const projName = new Map((S.st?.projects || []).map((p) => [p.id, p.name]));
    const threads = [...(S.st?.threads || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((t) => ({
      kind: "thread", label: t.title || "Untitled",
      sub: [t.projectId ? projName.get(t.projectId) : "", t.importedFrom ? `imported · ${t.importedFrom}` : "", t.archived ? "archived" : ""].filter(Boolean).join(" · "),
      run: () => goToThread(t.id),
    }));
    const projects = (S.st?.projects || []).map((p) => ({ kind: "project", label: p.name, sub: p.id === S.st?.activeProjectId ? "active project" : "", keywords: p.path, run: () => selectProject(p.id) }));
    const panels = PANEL_IDS.map((id) => ({ kind: "panel", label: PANEL_TITLES[id], sub: dock.isVisible(id) ? "shown" : "show", run: () => showPanel(id) }));
    // v2.2.2: index every real Options page (nested OPTIONS_TREE leaves) and open that exact page
    const sets = settingsSearchIndex().map((x) => ({ kind: "settings", label: x.label, sub: x.path ? `Settings › ${x.path}` : "Settings", keywords: x.keywords, run: () => settings.open(x.sec, { leaf: x.id }) }));
    const acts = [
      { kind: "action", label: "Visual Layout Editor", sub: prettyShortcut(shortcutFor(keybindRows, "layout.editor")), run: () => openLayoutEditor() },
      ...studioSearchItems({ enabled: studioCtx().enabled, hasProject: Boolean(currentProjectId()), shortcut: prettyShortcut(shortcutFor(keybindRows, "studio.toggle")), toggle: () => toggleStudio(), setup: () => studioSetup.open(), open: () => {
        setTab("board");
        studioTab.openCouncil();
      } }),
      { kind: "action", label: "New thread", run: () => $("#addThread").click() },
      { kind: "action", label: "Guided Project Creator", keywords: "wizard new project game app concept art create", run: () => projectWizard.open() },
      { kind: "action", label: "Import chats (Claude Code, Codex, Antigravity, Qwen, Copilot, Aider, OpenCode)", run: () => $("#importThreads").click() },
      { kind: "action", label: "Replay Quick Tour", keywords: "welcome tour help intro guide onboarding", run: () => replayTour() },
      { kind: "action", label: "Exit Hivemind Desktop", keywords: "quit close", run: () => quitApp() },
    ];
    return [...threads, ...projects, ...panels, ...sets, ...acts];
  },
});

// ---- thread menu "Export as Markdown": GET /api/threads/<id>/markdown -> <thread-title>.md
async function exportThreadMarkdown(t) {
  try {
    const r = await fetch(withToken(`/api/threads/${encodeURIComponent(t.id)}/markdown`), { headers: { "x-hivemind-token": authToken() || "" } });
    if (!r.ok) { let msg = `HTTP ${r.status}`; try { msg = (await r.json()).error || msg; } catch { /* not json */ } throw new Error(msg); }
    const cd = r.headers.get("content-disposition") || "";
    const name = (() => { const m = /filename\*=UTF-8''([^;]+)/i.exec(cd); try { return m ? decodeURIComponent(m[1]) : "chat.md"; } catch { return "chat.md"; } })();
    downloadText(await r.text(), name, "text/markdown");
    toast(`Exported ${name}`, { ms: 1800 });
  } catch (e) { failToast(e); }
}

// ---- v1.2.8 thread menu "Copy Catch-Up for Antigravity": GET /api/threads/<id>/handoff -> prompt on the clipboard
async function copyHandoffPrompt(t) {
  try {
    const r = await api(`/api/threads/${encodeURIComponent(t.id)}/handoff`);
    const n = Number(r?.newTurnsCount) || 0;
    await copyText(r.prompt, `Antigravity catch-up link (${n} new turn${n === 1 ? "" : "s"})`);
  } catch (e) { failToast(e); }
}

// ---- v1.2.34 one-click update (check = v1.2.5 opt-in GitHub Releases check): top-bar button -> progress card -> the
// server installs silently and this app restarts. Only the user's click ever starts a download.
const updateUi = createUpdateUi({
  button: $("#updatePill"), api, toast, quit: () => quitForUpdate(),
  openRelease: async () => {
    try {
      await api("/api/updates/open", {});
      toast("This release has no Windows installer — opened its page instead", { ms: 2600 });
    } catch (e) {
      failToast(e);
    }
  },
  // v2.1.4: no confirm box - with bees working the server pauses new work and the card offers Restart now / Cancel
});
/** The update helper waits for this app to exit, installs and opens it again (a plain browser tab just waits). */
async function quitForUpdate() {
  if (!IN_SHELL) return;
  saveDraftNow();
  saveChatScrollNow();
  try { uiMemory.flush({ leaving: true }); } catch { /* UI layout only */ }
  // A short moment, so the saves above are on their way before the window closes.
  await new Promise((r) => setTimeout(r, 250));
  try { await shellInvoke("win_quit"); } catch { /* the server exits by itself a few seconds later */ }
}
function renderUpdatePill(s) { if (!POPOUT) updateUi.setStatus(s); }
async function checkUpdates({ force = false } = {}) {
  try {
    const s = await api(`/api/updates/check${force ? "?force=1" : ""}`);
    renderUpdatePill(s);
    return s;
  } catch {
    return null;
  }
}

// ==== Start — first paint, first load, then live events and timers ====
(async function boot() {
  renderSeasonBtn();
  applyBootstrap(); // v1.2.3 Wave 2: the saved layout + look arrive inside index.html, so the first paint is already right
  renderLockBtn();
  dock.render(); // stored (bootstrap) or default layout right away (no empty flash)
  { // v1.2.34: the open thread's unsent message + chat box height come back
    const tid = S.threadId || "";
    const d = S.drafts.get(tid);
    S.drafts.delete(tid);
    loadComposerHeight(tid);
    if (d && !composer.value && !S.attachments.length) {
      composer.value = d.text;
      S.attachments = d.attachments;
      renderAttachments();
      composer.dispatchEvent(new Event("input"));
    }
    autosizeComposer();
  }
  await refreshState();
  initialStateReady = Boolean(S.st);
  if (POPOUT) {
    S.tab = POPOUT;
    syncTabs();
  } else setTab(localStorage.getItem("hmd_tab") || "chat");
  const voiceRefresh = voice.refresh();
  const quickLaunchLoad = quickLaunch?.load();
  const appBgDecode = (() => {
    try {
      const bg = document.getElementById("appBg");
      const raw = bg ? getComputedStyle(bg).backgroundImage : "";
      const m = raw && raw.match(/url\(["']?([^"')]+)["']?\)/);
      if (!m || !m[1] || typeof Image === "undefined") return Promise.resolve();
      return new Promise((resolve) => {
        const img = new Image();
        const done = () => resolve();
        img.onload = () => (typeof img.decode === "function" ? img.decode().then(done, done) : done());
        img.onerror = done;
        img.src = m[1];
      });
    } catch { return Promise.resolve(); }
  })();
  // v1.3.36: wait for every panel visible at launch AND active global/zone/chat background images to finish decoding
  // before CapturePreview snapshots the cloaked window for the hexagon reveal.
  const initialPanels = [
    api("/api/metrics").then((snap) => applyMetrics(snap), () => { /* offline */ }),
    refreshProviders(), S.st?.activeProjectId ? loadGit() : Promise.resolve(), loadPlanned(), loadExtensions(), workTimersUi.load(),
    quickLaunchLoad, voiceRefresh, backgrounds?.whenReady?.(), appBgDecode,
  ];
  whenInitialPanelsReady(initialPanels, { deadlineMs: PANELS_GATE_BUDGET_MS - (performance.now() - BOOT_T0), fonts: document.fonts })
    .catch(() => null)
    .then((res) => { renderKpis(); afterFirstPaint(res?.timedOut ? "gate-timeout" : "painted"); });
  // A panel that failed to load must not keep the live connection below from starting.
  await Promise.allSettled(initialPanels);
  renderKpis();
  connect();
  setInterval(() => { if (!document.hidden && S.st?.activeProjectId) loadGit(); }, 20_000);
  setInterval(() => { if (!document.hidden) refreshProviders(); }, 60_000);
  bus.emit("ready", true);
  loadQueue();
  // v1.3.13: check immediately on launch (non-blocking), every 5 min (ETag 304 = 0 quota), on focus, and via live SSE push
  if (!POPOUT) {
    checkUpdates();
    setInterval(() => checkUpdates(), 5 * 60 * 1000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) checkUpdates(); });
  }
  // v1.3.18: a fresh install opens First-Time Setup first (the Quick Tour follows when it is saved).
  if (shouldAutoOpenSetup({ settings: S.st?.settings, search: location.search, skip: Boolean(window.__HMD_SKIP_TOUR__), popout: Boolean(POPOUT) })) {
    firstSetup.open();
  // v1.2.3 Wave 3: first launch -> Welcome card (never in demo / screenshot runs or popped-out panel windows).
  } else if (shouldAutoOpenTour({ settings: S.st?.settings, search: location.search, skip: Boolean(window.__HMD_SKIP_TOUR__), popout: Boolean(POPOUT) })) {
    markTourCompleted(); // shown exactly once, even if the app is closed mid-tour
    setTimeout(() => { if (!quickTour.isOpen && $("#modalBack").hidden) quickTour.open(); }, 450);
  }
})();

// Automation hook (screenshots / diagnostics): read-only views + the same actions the UI buttons use.
window.__hmd = Object.freeze({ browserPanel, uiMemory, autoHide, topBarAutoHide, quickLaunch, chatPills, dock, board, seasons, usage, chatSearch, fileExplorer, sketchPanel, mediaStudio: () => mediaStudio, layout: () => layoutNow(), appearance: () => appearance, setAppearance: (p) => persistAppearance(p), switchProfile, setLocked, keybinds: () => keybindRows, quickSearch: () => quickSearch.open(), layoutEditor: () => toggleLayoutEditor(), quickTour: (at = 0) => quickTour.open({ at }), turnScrubber: () => turnScrubber.state(), jumpToTurn: (i) => turnScrubber.jumpTo(i), modelDrag: () => ({ dragging: !!modelDrag?.isDragging(), pending: pendingModelsRender }), densities: () => Object.fromEntries(DENSITY_PANELS.map((id) => [id, dockDensity?.densityOf(id) || null])), refitDensity: () => {
  dockDensity?.refit();
  return true;
}, renderModels: () => {
  renderModels();
  return true;
}, confirmBox: (o) => confirmBox(o || {}), promptText: (o) => promptText(o || {}), spell: () => ({ ...spellEngine.stats(), lastFix: spellCtl.lastFix }) });

window.addEventListener("keydown", (e) => {
  // v1.3.0: Chat in-thread Ctrl+F search (strictly scoped so it NEVER steals Ctrl+F from Browser or modals)
  if (shouldHandleChatFind({
    ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, key: e.key,
    chatVisible: dock.isVisible("chat"),
    browserFocused: Boolean(document.activeElement?.closest?.("#view-browser")) || (dock.isVisible("browser") && !document.activeElement?.closest?.("#view-chat") && !dock.isVisible("chat")),
    modalOpen: settings.isOpen || !$("#modalBack").hidden || !$("#lightbox").hidden || quickSearch.isOpen || Boolean(document.querySelector(".modal-overlay, dialog[open]")),
    activePaneId: document.activeElement?.closest?.(".dock-pane")?.dataset?.active || null,
  })) {
    e.preventDefault();
    e.stopPropagation();
    chatSearch.open();
    return;
  }
  if (e.key === "Escape") { if (!$("#lightbox").hidden) closeLightbox(); else if (dismissActiveModal()) { /* v1.2.26 audit R2: settles its promise (including overlay confirms over Settings) */ } else if (!$("#modalBack").hidden && settings.isOpen) settings.close(); else if (!$("#modalBack").hidden) { $("#modalBack").hidden = true; $("#modalBack").innerHTML = ""; } else if (chatSearch.isOpen) { chatSearch.close(); } else if (S.reopenChoice?.threadId === S.threadId && cancelReopenChoice({ restoreFocus: true })) { e.preventDefault(); } else if (sidePreview.isOpen) sidePreview.close(); }
  // Ctrl+, (settings), Ctrl+Z (layout undo) and every other shortcut: Settings › Keybinds (dispatcher above)
});

// Prevent a lone Alt press/release from activating Windows/browser menu mode and stealing focus from the chat box.
// Combos (Alt+Enter, Alt+L, Alt+Space, Alt+F4, Alt+Tab, Ctrl+Alt/AltGr, Alt+drag) keep working unchanged.
{
  let loneAlt = false;
  const isBareAlt = (e) => e.key === "Alt" && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing;
  window.addEventListener("keydown", (e) => {
    if (isBareAlt(e)) {
      if (!e.repeat) loneAlt = true;
      e.preventDefault();
    } else if (loneAlt) {
      loneAlt = false;
    }
  });
  window.addEventListener("keyup", (e) => {
    if (e.key === "Alt") {
      if (loneAlt && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing) e.preventDefault();
      loneAlt = false;
    }
  });
  window.addEventListener("blur", () => { loneAlt = false; });
}
