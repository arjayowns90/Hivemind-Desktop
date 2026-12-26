# Hivemind Desktop — Design Rules (living source of truth)

This document is the **non-negotiable engineering law** for Hivemind Desktop. It is organized by reusable **mechanism**,
not by release. Read the mechanism sections that match the files you touch BEFORE changing any window, WebView2,
Win32, layout, CSS, Browser, background command, audio, startup/update, settings or worker code.

**How the rules are enforced**

- Every rule below is machine-parsed (`server/design_rules.mjs`) and handed to coding bees automatically when their
  files or task match its `Applies-To`.
- Every non-`MANUAL` rule names a guard check (`<guard-file-stem>:<check-id>`) implemented in `tests/guards/`.
  Run them all in under 2 s with `node scripts/run_guards.mjs` (non-zero exit on any failure).
- `tests/guards/doc_sync.guard.mjs` fails when a rule has no registered guard, a guard check is not documented here,
  or more than **5** rules are `MANUAL`.
- Fixing a reusable bug? Add or extend the rule here AND its guard in `tests/guards/`. One-off fixes state
  `NO_NEW_GUARD_REASON: <why>` in the final report instead.

**Rule format (shared contract — keep it exact):** `## Mechanism: <Name>` sections; each rule is a
`### <RULE-ID>: <Short Title>` heading followed by `- Applies-To:`, `- Guard:`, `- Rule:` and the optional
`- Safe-Wrapper:` and `- Exceptions:` lines (WRK-23 and every MTH rule must have `- Exceptions:`).

---

## Mechanism: Windows & GPU

The core law: **one unified GPU compositor — zero competing surfaces.** Every monitor-wide glitch band, flicker and
black screen on Windows 10 + DirectComposition / Multi-Plane Overlay (MPO) came from asking Windows and the GPU to
draw, stack, clip, shadow, focus-switch or promote two or more competing surfaces on top of a live hardware-accelerated
WebView2. Leaving old fixed code untouched does NOT protect you if a new feature adds a competing surface through a
different API.

### GPU-00: Pre-build gate for every new surface
- Applies-To: src-tauri/**, web/**
- Guard: MANUAL
- Rule: Before adding ANY window, popup, menu, overlay, tooltip, animation, gesture or browser hook, answer: (1) does it draw inside the single host compositor, or stack a separate HWND, shadow, clipped region or overlay plane over a live GPU WebView2? (2) does it bounce focus/activation or churn compositor layers while WebView2 paints? (3) does every WebView2 surface keep one identical GPU configuration? If any answer adds a competing surface, STOP and unify it into the single pipeline, or tell the user the platform limit up front.

### GPU-01: No popup or shadowed overlay windows over WebView2
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-popup-hwnd
- Rule: Never create separate Win32 popup/overlay HWNDs (`WS_POPUP`, `CS_DROPSHADOW`, a `popup_menu.rs`, `WS_EX_TOOLWINDOW` menus, `SetForegroundWindow` focus bounces) over a live DirectComposition WebView2; all menus and popovers stay in the host DOM, coordinated by `web/airspace.js`.

### GPU-02: No window regions on GPU hosts
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-window-region
- Rule: Never call `SetWindowRgn` on any GPU-accelerated WebView2 host or child window; clip with layout, not OS regions.

### GPU-03: No non-client message overrides on frameless windows
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-nc-override
- Rule: Never override `WM_NCACTIVATE` (e.g. `LPARAM(-1)`) or `WM_NCPAINT` on frameless WebView2 windows; DWM owns non-client painting and activation.

### GPU-04: One identical WebView2 argument set
- Applies-To: src-tauri/**, src-tauri/tauri.conf.json
- Guard: gpu_args:identical-browser-args
- Rule: Every WebView2 surface (`splash`, `main`, `reveal`, `popout-*`, `browser-tab-*`, `browser-popup-*`, native Browser profiles) uses the same `webview_args()`/`additionalBrowserArgs` so Chromium never splits GPU state (`0x8007139F`); the defaults stay `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`.
- Safe-Wrapper: `.additional_browser_args(webview_args())` on every `WebviewWindowBuilder` / `WebviewBuilder`

### GPU-05: Permanent GPU windows stay opaque
- Applies-To: src-tauri/**, src-tauri/tauri.conf.json
- Guard: gpu_surface:opaque-permanent-windows
- Rule: Never set `transparent: true` on permanent GPU WebView2 windows (`main`, `popout-*`, Browser tabs); only the short-lived `splash` and `reveal` transition windows may be transparent, and `reveal` closes right after handoff.

### GPU-06: Child webviews stay clipped
- Applies-To: src-tauri/src/lib.rs, src-tauri/src/native_browser.rs
- Guard: gpu_surface:clip-styles-enforced
- Rule: Keep `WS_CLIPSIBLINGS | WS_CLIPCHILDREN` enforced on `WRY_WEBVIEW` HWNDs so sibling child webviews never overlap unclipped.

### GPU-07: Resource filters stay narrowly scoped
- Applies-To: src-tauri/**
- Guard: gpu_surface:no-global-resource-filter
- Rule: `WebResourceRequested` filters are only the loopback `hmd_port` origin patterns plus the capped scoped ad-block tracker-host patterns (`https://<host>/*`, `https://*.<host>/*`, see GPU-12); never a global `*` filter (plain `w!("*")` or any `HSTRING::from("*")` form), never `*://*`, `http://*/*` or `https://*/*`.

### GPU-12: Ad-block filters stay strictly scoped, capped, and non-blocking
- Applies-To: src-tauri/src/native_browser.rs, server/adblock_rules.mjs, server/v2_routes.mjs, web/browser_panel.js, web/v2_options_panel.js
- Guard: gpu_surface:adblock-filters-scoped
- Rule: The Ad & Tracker Blocker registers at most `ADBLOCK_MAX_SCOPED_PATTERNS` (250) WebView2 filters, built in Rust by `scoped_adblock_patterns()` as only `https://<host>/*` + `https://*.<host>/*` for validated, non-loopback hosts (`server/adblock_rules.mjs` mirrors the same cap); domains past the cap go through per-tab CDP `Network.setBlockedURLs` (re-pushed on navigation and cleared on allowlisted / loopback pages). Inside the `WebResourceRequested` handler the check is in-memory only — an atomic `enabled` flag, a non-blocking `try_read()` and the pure `adblock_decision()` (no `.lock()`, IPC, HTTP, CDP or `emit`) — and never blocks top-level documents, loopback or allowlisted sites; the page address and the WebView2 environment are kept from `SourceChanged` / tab creation, so a request costs no extra COM round trip (`Source()`, `Environment()`) — they are looked up again per request only when that `SourceChanged` registration or environment lookup failed; blocked ad requests get an empty 204 (`ADBLOCK_BLOCKED_STATUS`, not an error that ad scripts retry on) while Hivemind's own loopback server stays a hard 403, and an atomic counter, raised only after `SetResponse` succeeded, is read by `browser_native_adblock_stats`. Cosmetic `##selector` rules are strictly validated (no braces, `@import`, `url(` / `expression(`) and live in one `<style id="hmd-adblock-cosmetic">` that is removed at once when disabled or the site is allowlisted.
- Safe-Wrapper: `scoped_adblock_patterns()` + `adblock_decision()` in `src-tauri/src/native_browser.rs`

### GPU-08: No synthetic pinch gestures
- Applies-To: src-tauri/**, web/**, server/**
- Guard: gpu_surface:no-synthetic-pinch
- Rule: Never dispatch `Input.synthesizePinchGesture` from wheel events; use deterministic `Emulation.setPageScaleFactor` or in-app CSS `transform` (`web/lens_zoom.js`).

### GPU-09: No compositor layer churn on hover
- Applies-To: web/**/*.css, web/styles.css
- Guard: gpu_css:no-hover-layer-churn
- Rule: No `:hover` rule may toggle `backdrop-filter` or `will-change` (or otherwise create/destroy composited layers) on top-bar icons, dividers or any control.

### GPU-10: Video stays smooth while chrome moves
- Applies-To: web/styles.css, web/auto_hide.js, web/flex_dock.js
- Guard: gpu_css:browser-chrome-in-flow
- Rule: Auto-hide bars and divider drags resize in-flow with `transition: none` while the Browser is visible; never hide the WebView2 or freeze its video during layout chrome motion.

### GPU-11: GPU bans stay documented for agents
- Applies-To: docs/DESIGN_RULES.md, AGENTS.md
- Guard: gpu_docs:bans-documented
- Rule: This document and `AGENTS.md` both name the banned APIs (`WS_POPUP`, `CS_DROPSHADOW`, `SetWindowRgn`, `WM_NCACTIVATE`, `WM_NCPAINT`, `Input.synthesizePinchGesture`, `webview_args()`) and `AGENTS.md` points agents at `node scripts/run_guards.mjs`.

---

## Mechanism: Menus & Overlays

Menus, popovers, tooltips, toasts and in-window chrome (pane headers, Browser bars, dividers) all draw inside the one
host DOM. The native Browser page is a child window, so anything that must sit above it is routed through airspace.

### MNU-01: Menus are DOM, never native popup menus
- Applies-To: src-tauri/**, web/context_menu.js, web/menu_items.js, web/composer_menu.js
- Guard: menus_overlays:no-native-popup-menu
- Rule: Context menus and popovers are rendered by the DOM menu engine (`web/context_menu.js`); never `TrackPopupMenu`, `CreatePopupMenu` or a Tauri `popup_menu` over a WebView2 (the tray icon's shell menu is the only native menu).
- Safe-Wrapper: `createContextMenu()` in `web/context_menu.js`

### MNU-02: Every modal and un-mirrored menu is visible to airspace
- Applies-To: web/airspace.js, web/context_menu.js, web/composer_menu.js, web/app.js
- Guard: menus_overlays:airspace-covers-overlays
- Rule: `web/airspace.js` watches every modal (`#modalBack`, `.modal-overlay`, `dialog[open]`, `#lightbox`, …) and, as a safety net, every flat menu that could NOT be mirrored (`.ctx-menu`, `.menu`, `[role='menu']` without `data-overlay-mirror="1"`), plus the 4 × 4 point probe, drag and auto-hide checks, so the native Browser page yields to them; popovers are handled by MNU-07 instead (in-flow, clamped or mirrored), never by a freeze.

### MNU-03: Tooltips never cover the hovered control
- Applies-To: web/app.js, web/styles.css
- Guard: MANUAL
- Rule: Place tooltips cleanly above or below the hovered button/row; they must never overlap the control they describe.

### MNU-04: Over-page toasts stay compact
- Applies-To: web/styles.css, web/api.js, web/airspace.js
- Guard: menus_overlays:toast-over-page-compact
- Rule: `.toast.over-page` forces `bottom: auto !important` and `toast()` clears the inline `bottom`, so `top` and `bottom` can never combine into a stretched vertical box.

### MNU-05: Solo stage panes have no tab header
- Applies-To: web/styles.css, web/flex_dock.js
- Guard: menus_overlays:solo-stage-no-header
- Rule: Single-panel stage panes (`browser`, `chat`, `diffs`, `terminal`, `plan`, `board`, `arcade`, `scheduled`, `sketch`, `media`) hide `.dock-head` via `data-stage="solo"`.

### MNU-06: Browser bar geometry and edge docking
- Applies-To: web/styles.css, web/browser_bar_layout.js, web/browser_panel.js, web/flex_dock.js
- Guard: menus_overlays:browser-bar-geometry
- Rule: Horizontal Browser bar rows stay `36px` tall; inner Browser dividers stay muted until hovered while main dividers keep the accent; dragging empty Tabs/Address space docks that strip Top/Left/Right/Bottom (or 2-row stacked); double-clicking a divider docks its panel/bar into an edge chevron tab, and items docked on one edge share ONE stacked chevron that restores in strict LIFO order.
- Safe-Wrapper: `pushEdgeDock()` / `removeEdgeDock()` in `web/browser_bar_layout.js`

### MNU-07: Popovers mirror or stay in-flow instead of dodging or freezing video
- Applies-To: web/airspace.js, web/app.js, web/context_menu.js, web/browser_panel.js, web/browser_data.js, web/styles.css, web/popover_room.js, web/top_notices.js, web/lens_zoom.js
- Guard: menus_overlays:popovers-mirror-or-inflow
- Rule: No popover may freeze a playing Browser video or be pushed sideways around it. Browser find bar, drawer, omnibox and bookmark popover are in-flow (`.br-find` / `.br-omnibox` / `.br-pop` rows of `.br-center`, `.br-drawer` a column of `.br-mid`, `transition: none`, never `position: absolute|fixed`) so the stage shrinks and WebView2 re-syncs; the composer, slash and context popovers clamp their height to the room above the composer inside the Chat pane (`watchPopoverRoom()`); the update card and lens pill move into the top bar (`#tbNotices`) while the Browser is visible; top-bar `.menu` dropdowns, •••, profile and bookmark-folder menus that would reach over a live page open through the mirrored DOM menu engine (`mirrorTopMenu()` → `createContextMenu()`); and none of these classes appear in airspace's `MENU` freeze list. `dodgeTopMenuFromBrowser` and `clampAvoidRect` stay deleted. A Left Alt+Wheel lens over the Browser pane drives native `browser_native_lens_zoom`, and elsewhere zooms only the hovered pane.
- Safe-Wrapper: `mirrorTopMenu()` in `web/app.js` + `watchPopoverRoom()` in `web/popover_room.js` + `createTopNoticeDock()` in `web/top_notices.js`

### MNU-08: No horizontal or resting scrollbars
- Applies-To: web/styles.css, web/side_preview.js, web/bees_panel.js, web/studio_hive_view.js, web/studio_setup.js
- Guard: menus_overlays:no-resting-scrollbars
- Rule: `web/styles.css` never uses bare two-axis `overflow: auto|scroll` or `overflow-x: auto|scroll` (use `overflow-y: auto; overflow-x: hidden`); sidebar / dock scroll areas (`.dock-body.scroll`, the Bees sections, `.sp-body`) set `scrollbar-width: none` so no scrollbar paints at rest or on hover, while wheel / touch / keyboard scrolling keep working; a zoomed Side Preview image pans on both axes through `panHost()` / `panBy()` (drag, wheel, Shift+wheel, arrow keys) inside an `overflow: hidden` box.
- Safe-Wrapper: `panHost()` / `panBy()` in `web/side_preview.js`

### MNU-09: Strips drag from empty space, never a visible grip
- Applies-To: web/browser_panel.js, web/browser_strip.js, web/flex_dock.js, web/quick_launch.js, web/index.html, web/hold_move.js, web/styles.css
- Guard: menus_overlays:no-visible-drag-grips
- Rule: The Browser Tabs / Address strips, fixed-height dock boxes, the Quick Launch bar and the inline Commands strip render no `⋮⋮` grip (`br-strip-grip`, `dock-box-grip`, `ql-grip`, `cmd-grip`); each is dragged from its own empty space (`wireStripDockDrag()`, the Quick Launch bar `pointerdown`, and `[data-drag-space]` strips picked up by `web/flex_dock.js`), so nothing loses dragability. In-page `page_dock_init.js` docking grips are separate and stay.
- Safe-Wrapper: `data-drag-space="<panel>"` + `DRAG_SPACE_SKIP` in `web/flex_dock.js`

### MNU-10: The shared modal backdrop has one owner at a time
- Applies-To: web/app.js, web/settings_modal.js, web/chat_import_modal.js, web/studio_setup.js, web/project_wizard.js, web/studio_hive_view.js, web/methods_upgrade.js
- Guard: menus_overlays:modal-back-one-owner
- Rule: Everything that writes into `#modalBack` first ends the dialog living there: `modal()` calls `dismissActiveModal()`, Import chats its `dismissOpen()` hook, Settings calls its `dismissHosted()` hook on open and close. A dialog module that keeps a "still open" session checks that its element is connected and its backdrop shown before reusing it, else ends the old session and opens anew (Studio Setup, Guided Project Creator). Its own Escape handler gives way only to a dialog ABOVE it (`overlayAbove(el)`): opened over Settings it sits inside a `.modal-overlay` itself, and bailing on that one would let the generic handler drop unsaved input without asking. Delegated click handlers on a bar only accept a `closest()` match INSIDE that bar, so a `data-*` state flag on an ancestor can never swallow its buttons. A dialog opened from another one (Audit & Upgrade over Studio Setup) goes through `modal(html, { overlay: true })` and repaints only inside its root element, so `modal()` keeps Escape, Tab and the focus return.
- Safe-Wrapper: `dismissActiveModal()` + `dismissHostedModal()` in `web/app.js` + `overlayAbove()` in `web/studio_hive_view.js`

### MNU-11: A panel view the user opened always shows
- Applies-To: web/app.js, web/v2_ui_bridge.js, web/dock_density.js, web/styles.css
- Guard: menus_overlays:opened-panel-view-shows
- Rule: A view opened inside a dock panel (LIVE USAGE's Ledger) is visible at once whatever its data: controls plus a plain loading / empty / failed line, never an empty box. While it is open (`data-ledger-open="1"`) auto density may not pick `ultrathin`, the panel's normal content steps aside and the pane body scrolls up / down; opening and closing re-pick the density at once with `dockDensity.refresh(id)`, so the old view comes back exactly. The same holds when even the tightest allowed density does not fit: `data-dd-scroll` lets the pane body scroll up / down instead of clipping.
- Safe-Wrapper: `onToggle` of `attachUsageLedgerSummary()` + `refresh(id)` of `createDockDensity()`

### MNU-12: A tooltip keeps its text inside its box and its box inside the window
- Applies-To: web/app.js, web/usage_chart.js, web/styles.css
- Guard: menus_overlays:tooltip-contained
- Rule: `.tooltip` and `.u-tip` take their width from the text (`width: max-content` with a max-width) and break anywhere, so a long path or link without spaces wraps instead of running out of the dark box. The size is measured after wrapping. Text that is too tall for both sides of the control is cut at the roomier side (at the window's height when a very tall control leaves no room at all), and left, top, right and bottom are clamped last, so the box never leaves the window and an ordinary tooltip never covers its own control. The Live Usage tooltip follows the same order inside its pane (`placeTipY()`).
- Safe-Wrapper: `show()` of the shared tooltip in `web/app.js` + `placeTipY()` in `web/usage_chart.js`

---

## Mechanism: Background Commands

Every background child process must start without a console window (no `conhost.exe` flash on Windows 10/11) and
must never inherit the server's per-launch `HIVEMIND_ACCESS_TOKEN`.

### BG-01: Node child processes never show a console
- Applies-To: server/**
- Guard: background_commands:node-spawn-hidden
- Rule: In `server/`, every `spawn`/`execFile`/`fork` call either goes through the hidden wrappers or passes `windowsHide: true` itself; only `launchDesktop()` (GUI launchers only) may run unhidden.
- Safe-Wrapper: `spawnHidden()`, `execHidden()`, `execHiddenAsync()` in `server/subprocess.mjs`

### BG-02: Wrappers force hidden windows and strip the token
- Applies-To: server/subprocess.mjs, server/runners.mjs
- Guard: background_commands:wrappers-hide-and-strip
- Rule: `spawnHidden()` / `execHidden()` always pass `windowsHide: true` and an env without `HIVEMIND_ACCESS_TOKEN` (any letter case), and bee runs build their env with `stripAccessToken()`.
- Safe-Wrapper: `stripAccessToken()` + `withZeroFlashEnv()` in `server/subprocess.mjs`

### BG-03: PowerShell runs hidden with no profile
- Applies-To: server/**
- Guard: background_commands:powershell-hidden-args
- Rule: Every PowerShell launch from `server/` passes `psHiddenArgs()` (`-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden`).
- Safe-Wrapper: `psHiddenArgs()` in `server/subprocess.mjs`

### BG-04: Rust console tools use CREATE_NO_WINDOW
- Applies-To: src-tauri/src/**
- Guard: background_commands:rust-no-console
- Rule: Non-test Rust code that starts a console program (`cmd`, `powershell`, `taskkill`, `reg`, `git`, `node`, …) sets `.creation_flags(CREATE_NO_WINDOW)` on that `Command`.
- Safe-Wrapper: `hivemind-desktop.exe --exec-hidden` relay (`src-tauri/src/main.rs`)

### BG-05: CLI auto-update is opt-in, hidden and gated
- Applies-To: server/cli_watcher.mjs, server/v2_routes.mjs, web/v2_options_panel.js
- Guard: background_commands:cli-update-gated
- Rule: `createCliWatcher()` defaults `autoUpdateEnabled` to `false`; only the user's own toggle (`POST /api/v2/cli-watcher/config` or `POST /api/v2/cli-updates/config { autoUpdateClis }`) persists it in `cli_watcher_state.json`. v2.5.0: the update method follows the install channel detected from the RESOLVED executable path (`detectInstallChannel()`: `"npm"` for npm globals / `node_modules` / `.cmd` shims, `"native"` for the vendor's own folders such as `Claude-Data`, `AppData\Local\agy`, `OpenAI\Codex\bin`, else `"unknown"`): a confirmed native install of an allowlisted CLI runs ONLY its official self-update `[<resolved exe>, ...NATIVE_UPDATE_ARGS[cliId]]` (`claude update`, `agy update`, `codex update`; the target must be that CLI's own absolute binary, `nativeExeOk()`), while npm / unknown installs of a `WATCHED_CLIS` entry with a valid `npmPackage` run exactly `npm install -g <npmPackage>@latest` (never npm for a native install) through the ABSOLUTE npm launcher from `resolveNpmCommand()` (`npm.cmd` next to `node.exe` / on PATH on Windows — a bare `npm` never starts there). Cursor / Grok binaries are looked up in discovery's `extraClis` too (`cliBinaryPath()`). Both go through `execHiddenAsync` (BG-01..BG-03, argv only, never `shell: true`), bounded by `UPDATE_TIMEOUT_MS`, only AFTER `canAutoUpdate()` allowed it (never while pinned or while a bee uses that CLI; a manual Update Now passes `forceManual: true` but is still blocked by pins / busy bees) and inside the shared `cliLock.withLock()` (V2M-04); they require a valid pre-update version (probed first when unknown), re-resolve the executable after the install, re-probe it (a failed `--version` is never parsed) and report `updated` ONLY when `compareSemver(new, old) > 0` (`downgraded` / `unchanged` / `unverified` are `ok: false`). The 6-hour background check (`startAutoUpdateTimer()`) is `.unref()`'d, does nothing at all (no probe, no network) unless auto-update is on, and `v2.close()` stops it.
- Safe-Wrapper: `updateCli()` + `autoUpdateTick()` in `server/cli_watcher.mjs`

---

## Mechanism: Model Catalog

v2.5.0 hot model catalog: new models (e.g. Opus 5.6) reach the pickers and seat defaults without a release, strictly
inside each seat's own model family, gated on what the installed CLI can really run, and never over a user's pin.

### MOD-01: One family-preserving seat model resolver with numeric revisions
- Applies-To: server/cli_models.mjs, server/model_updater.mjs, server/index.mjs, models.json
- Guard: model_catalog:sole-seat-resolver
- Rule: `resolveSeatModel()` in `server/cli_models.mjs` is the ONLY resolver of a seat's default model (`applyModelOverlay()` calls it for every CLI seat; no second resolver / revision comparator anywhere in `server/`). Order: (1) the chat's own Direct pick (that chat only, never written to `modelPins`); (2) `modelPins[seat]` (present = pinned, absent = Follow latest) kept as-is, flagged `pinUnavailable: true` only when live evidence shows it unusable and `upgradeAvailable: { id, label }` when a newer eligible same-family model exists; (3) the highest eligible revision inside the baseline's own family (the built-in default, or a catalog / Codex-flagship designated default) — `compareRevision()` compares numeric tuples part by part (`[5, 6] > [5, 5]`, `[5, 10] > [5, 9]`, never lexical), never a cross-family move and never below the baseline; `claude` / `fable` need a candidate's `minCliVersion` met by the installed claude version (`compareSemver()`), `gclaude` / `gemini` need positive FRESH `agy models` evidence for the EXACT final `agyModelId(id, effort)` among the raw listed ids (a `-low`-only listing never promotes a `-medium` dispatch; a remote designated baseline never bypasses it), `codex` needs Codex `models_cache.json` evidence; (4) the last accepted compatible default; (5) a safe eligible built-in, else `{ id: null, unavailable: true }`. Session-only `suppressed` ids (a CLI rejected them at runtime; a `<seat>:<id>` entry from `modelUpdates.suppress(seat, id)` applies to that seat only) are never auto-retried — the orchestrator's `noteUnsupportedModel()` suppresses a rejected AUTO-PROMOTED default and posts a "Retry with <model>" suggestion instead, and a warm resumed Queen session keeps the model it started with (`thread.cliSessionModels`) until a fresh session begins. `models.json` stays `schema: 1` with conservative legacy `default` fields (v2.4.x compatible) and additive `family` / `revision` / `minCliVersion` metadata (`tests/models_json_schema.test.mjs` in CI).
- Safe-Wrapper: `resolveSeatModel()` + `compareRevision()` in `server/cli_models.mjs`

### MOD-02: model_updater.mjs is the sole catalog cache writer and never writes pins
- Applies-To: server/model_updater.mjs, server/index.mjs, server/backup_sync.mjs, server/v2_routes.mjs
- Guard: model_catalog:sole-cache-writer
- Rule: Only `server/model_updater.mjs` writes `<dataDir>/models_catalog_cache.json` (`saveOverlayCache()` → `writeJsonAtomic()`; a failed write keeps the overlay for this session and reports `cacheWrite: { ok: false, notice: "Session only" }`). It stores model ids, labels, efforts, revision metadata, `agy models` ids and timestamps only (no `exePath`, env, home folder or credential — DAT-04) and is listed in `BACKUP_DISPOSABLE` (DAT-03). Each `(provider, model)` is merged field by field: live CLI evidence is the authoritative ceiling, the remote `models.json` adds `label` / `family` / `revision` / `minCliVersion`, built-ins are the offline baseline. A refresh only READS `settings.modelPins` — it never writes them; a pinned seat moves only through Settings or an explicit `POST /api/v2/cli-updates/upgrade-pin` click, validated by `isFamilyUpgrade()` against the REAL installed CLI versions and live listings (no fabricated version / evidence) with the pins re-read after awaiting discovery; Settings syncs its draft + baseline through `onPinUpgraded`. The remote repo defaults to `DEFAULT_REPO` and a failed online refresh returns `ok: false` + `error`. Only the `local` scope probes binaries / `agy models` / the Codex cache, and BYOK `/models` calls (saved API keys) run only on a `manual` refresh. Refreshes are single-flight with escalation (`createRefreshCoordinator()`: a covered request shares the running pass, a wider manual / network request queues at most ONE widened follow-up); online auto-refresh (`settings.autoRefreshModels`, default ON) and local reconcile (`settings.autoReconcileLocal`, default ON) run on their own `.unref()`'d timer (`startModelAutoRefresh()`), independent of the opt-in CLI auto-update. "New models ready: Opus 5.6" / "available" notices go out once per seat / model through the deduplicated `announced` ledger on the existing `models` SSE event; fresh sessions pick up the resolved default immediately.
- Safe-Wrapper: `refreshModels()` + `saveOverlayCache()` + `createRefreshCoordinator()` in `server/model_updater.mjs`

### MOD-03: `agy models` runs only from cli_models.mjs, hidden and bounded
- Applies-To: server/cli_models.mjs, server/index.mjs, server/orchestrator.mjs, server/runners.mjs
- Guard: model_catalog:agy-models-bounded
- Rule: `agy models` is spawned ONLY by `listCliModels("agy")` in `server/cli_models.mjs`, through `execHiddenAsync` (BG-01..BG-03) with `timeout` <= 8 s (`AGY_MODELS_TIMEOUT_MS`), `maxBuffer: 2 MiB` and the child-only `AGY_CLI_DISABLE_AUTO_UPDATE=true`; it is skipped while an update / install holds the agy CLI (`cliLock.holder("agy")`) and only runs on a manual / local-reconcile refresh from `server/index.mjs`, never per chat turn. Output is untrusted data: a UTF-8 BOM is stripped, only `<id>\t<Label>` rows with a valid id are kept, and `foldAgyRows()` folds `-low` / `-medium` / `-high` / `-xhigh` variants into one entry while special ids such as `gemini-pro-orchestrator` keep their exact id with no invented effort suffix.
- Safe-Wrapper: `listCliModels()` + `foldAgyRows()` in `server/cli_models.mjs`

### MOD-04: "Retry with <model>" never truncates the chat
- Applies-To: web/app.js, server/index.mjs, server/state_store.mjs, server/orchestrator.mjs
- Guard: model_retry:non-destructive-retry
- Rule: The "Retry with <model>" button on an unsupported-model notice (`meta.unsupportedModel`, shown only when it carries an explicit `retryModel` and is not `retried`) calls `retryUnsupportedModel()`, which POSTs `{ messageId, fallbackModel }` to `POST /api/threads/:id/retry-model` — never `edit-resend` / `regenerateReply()`. The route resolves the failed run's own prompt through the pure-read `store.unsupportedRetryTarget()` (400 unless `fallbackModel === retryModel`, 409 when already retried or a plan waits), answers 409 when the seat's live resolved model is no longer that `retryModel`, marks the notice `retried`, and re-sends the prompt as a NEW message through `orchestrator.submitMessage()` (`meta.retryOf`), so later messages are never truncated and CLI sessions are never cleared.
- Safe-Wrapper: `unsupportedRetryTarget()` in `server/state_store.mjs` + `retryUnsupportedModel()` in `web/app.js`

---

### MOD-05: The difficulty tier picks only Claude models the resolver accepted
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/studio.mjs, server/model_updater.mjs, web/settings_modal.js
- Guard: model_catalog:difficulty-tier
- Rule: `pickClaudeTier()` in `server/router.mjs` is the only place that swaps a Claude seat's model for a task (light Sonnet 5.5, standard Opus 5.5, deep Opus 5.6; attempt 2 or later is always deep). It returns null, so the seat keeps its own model, when `settings.smartModelTiering` is false, for another vendor's seat, for a pin on the card (`modelPins[seat]`, `modelSource === "pin"`) and when the item names a model; the Queen, the Scout slot, manual slash bees, a pinned Lead and climb critics never reach it. A model in `blockedModels` (CLI older than `minCliVersion`, version unknown, rejected at runtime) or `unlistedModels` (missing from a fresh `agy models` listing) is never asked for, and Opus 5.6 only on a `claude` seat that `resolveSeatModel()` resolved; otherwise the next lower tier or the seat's model runs and the reason says so. A tiered model the CLI rejects is suppressed like an auto-promoted default (`tieredModel` -> `noteUnsupportedModel({ tiered })`), never treated as the user's choice; for a Lead only a model named in the pin is (`pickLead().modelPinned`), so an unpinned or seat-only Lead on the seat's default stays recoverable. For bees and Leads only the CLI's error and stderr count as a rejection, never their answer text. With `specialtyRouting: false` the specialty does not count for the difficulty either. A suggested Lead names the seat's own model, because Use turns it into a pin. A failover to another seat drops a model the item named. The chosen model and why go into the worker's `routingReason`.
- Safe-Wrapper: `pickClaudeTier()` + `difficultyOf()` in `server/router.mjs`

## Mechanism: CLI Plugins

v2.5.0 Unified CLI Plugins & Skills: Claude Code, Antigravity (`agy`) and Codex plugins are discovered and changed
through their OWN CLIs, from one backend module, with server-side target resolution, explicit approval of any command
a plugin declares, and honest per-CLI reach. Read-only runs never fire a third-party hook.

### PLG-01: One plugin spawner, server-resolved targets, no blind approval
- Applies-To: server/cli_plugins.mjs, server/index.mjs, server/v2_routes.mjs
- Guard: cli_plugins:sole-plugin-spawner
- Rule: `server/cli_plugins.mjs` (`createCliPlugins()`, created only in `server/index.mjs`) is the ONLY file that builds a CLI `plugin` argv; it runs every command through `execHiddenAsync` (BG-01..BG-03, fixed argv arrays, no `child_process` import, never `shell: true`) and never passes `-y` / `--yes` / `--bare`. A Browse install sends only `{ cli, catalogId }`: the server maps `entryNames[catalogId]` to `<name>@<marketplace>` and requires exact membership in the CURRENT `available` snapshot (a `plugin_01…` id, UUID or display name never reaches argv; unresolved listings stay details-only, `installable: false`); `uninstall` / `enable` / `disable` / `update` need an id from the last successful installed probe (`@builtin` entries are toggle-only). Every argv id passes `validatePluginTarget()` (`PLUGIN_TARGET_RE` `^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,80})?$`, no leading `-`, `..`, whitespace, control chars, slashes or UNC); an agy `+ Add` source is a `GITHUB_URL_RE` URL or a canonical absolute local folder (no UNC, drive root, symlink or junction). Review tiers come from an EXACT allowlist (`reviewTierOf()`: `anthropic` / `official` → `anthropic`, `partner` → `partner`, everything else `none`), and a reviewed listing whose published entry lacks a matching sha is `unpinned` (`pinnedReview()`). Mutations are two-step: `planMutation()` returns a single-use 5-minute plan token bound to `{ cli, action, pluginId, sha, catalogRev }` plus the exact catalog entry snapshot (`repoUrl`, `version`, `sha`, `reviewTier`) with an explicit "Unreviewed" / "Unpinned" warning; `revalidatePlan()` re-checks it (409 on any change) inside the lock right before EVERY spawn, including the `--accept-command` retry; `applyMutation({ planToken, acceptCommandToken })` revalidates, runs inside `cliLock.withLock(cli, { op: "plugin-mutation" })` (409 `CLI_BUSY`), installs Claude plugins as `plugin install <pluginId> -s user --json`, parses the LAST stdout line even on a nonzero exit and, when it carries a `shownCommand`, releases the lock and answers `needs_command_approval` with a server-held `acceptCommandToken` — only for the COMPLETE verbatim text (`shownCommandText()`: newlines kept, other control / bidi chars shown as escapes, missing / empty / > 16 KiB refused with no token), rendered whole in a `<pre>`; only that token re-runs the install with `--accept-command <server-held sha256>`. Every mutation re-probes the installed list under the lock (`verified | unchanged | unverified | failed`), then calls `extChanged()` (existing `extensions` SSE). Codex `enable` / `disable` / `update` and agy `update` answer an honest `400 { unsupported: true }`; agy / Codex `--json` support is detected from `plugin --help` once per CLI version.
- Safe-Wrapper: `planMutation()` + `applyMutation()` + `validatePluginTarget()` in `server/cli_plugins.mjs`

### PLG-02: Plugin discovery is bounded, dormant and disposable
- Applies-To: server/cli_plugins.mjs, server/index.mjs, server/backup_sync.mjs, web/plugins_store.js, web/styles.css
- Guard: cli_plugins:bounded-dormant-probes
- Rule: Every CLI call in `server/cli_plugins.mjs` has a `timeout` and a `maxBuffer`: `plugin list --json` 8 s / 2 MiB (agy with the child-only `AGY_CLI_DISABLE_AUTO_UPDATE=true`), `plugin list --available --json` 20 s / 16 MiB (`AVAILABLE_MAX_BUFFER`) with the UTF-8 BOM stripped (`stripBom()`) before `JSON.parse`, run only on panel open or an explicit Refresh (Codex `--available` only on Refresh). Nothing probes at startup or inside `GET /api/extensions`: `cliPlugins.refresh()` runs only from the `/api/cli-plugins/*` routes (`POST /api/cli-plugins/refresh` answers 202), single-flight per CLI with stale-while-revalidate, the last known-good snapshot kept on failure / timeout, every snapshot tagged `fresh | stale | probing | timeout | missing`, probes skipped while `cliLock.holder(cli)` is set, and `cliWatcher` `onUpdated(cliId)` marks that CLI stale (`markStale()`). Codex falls back at once to `~/.codex/skills`, `<project>/.agents/skills` and `~/.codex/config.toml`. Claude's `plugin-directory-cache-v2.json` is read with `fs.promises` (16 MiB cap), parsed once per `(mtimeMs, size)`, keeps only `claude_code` surfaces and drops the review badge of a listing whose published sha differs from `reviewed_commit` (`unpinned`). Queries are bounded server-side: `GET /api/cli-plugins/catalog` clamps `limit` to `MAX_CATALOG_LIMIT` (<= 48) and `q` to 80 chars with page-replace cursors, `GET /api/cli-plugins/shelves` returns at most 8 shelves of 6 (Anthropic Official, Partner Reviewed, keyword categories; reviewed-only unless `showUnreviewed=1`; "Your plugins" never lists `@builtin`). Every probe captures the per-CLI generation (`s.gen`); a mutation or `markStale()` bumps it, so a slower older probe is discarded and never resurrects a removed plugin. Claude's local directory is read on every catalog query (details-only until `available` arrives). `<dataDir>/cli_plugins_cache.json` is written atomically by `sanitizeCacheForDisk()` with only `CACHE_FIELDS` (`id`, `pluginId`, `name`, `version`, `enabled`, `reviewTier`, `marketplace`, `sha`, `category`, `type`) and timestamps — no free-text description / keywords / scope — no `exePath`, path, env or token (DAT-04) — and is listed in `BACKUP_DISPOSABLE` (DAT-03). The storefront (`web/plugins_store.js`, Settings › Extensions & Plugins, DOM-only inside `#modalBack`) pages with a cursor that REPLACES the page (`PAGE_SIZE` 24, `export const MAX_CARDS = 48` hard cap via `applyPage()`, one shared Browse budget across "Your plugins" + page / shelves + HMD cards via `allocateBrowseCards()`; never `insertAdjacentHTML` / `.append()` / `innerHTML +=` / item concatenation), and every `.plg-*` rule in `web/styles.css` has no `backdrop-filter`, no `will-change` (GPU-09) and no two-axis / horizontal `overflow: auto|scroll` (MNU-08); the header is opaque and non-sticky, and the search input is rendered once so focus and caret survive every re-render.
- Safe-Wrapper: `refresh()` + `sanitizeCacheForDisk()` + `catalog()` in `server/cli_plugins.mjs` + `applyPage()` in `web/plugins_store.js`

### PLG-03: Read-only runs fire no hooks and bees see honest, per-CLI skills
- Applies-To: server/runners.mjs, server/extensions.mjs, server/orchestrator.mjs, server/index.mjs, server/cli_plugins.mjs
- Guard: cli_plugins:readonly-hooks-and-skill-summary
- Rule: Every read-only Claude run (fresh or resumed Queen, Read-Only bee, END NOW) passes `--settings {"disableAllHooks":true}` (`CLAUDE_READONLY_SETTINGS`) next to `--strict-mcp-config`, so no plugin or user hook fires inside it; never `--bare` (it breaks Claude Max OAuth). `server/extensions.mjs` discovers `~/.codex/skills` (`codex`) and `<project>/.agents/skills` (`project-agents`), `bridgeTargetInfo("codex").skillSources` is `["codex"]` (no self-copy), and ONE exported `SKILL_PRIORITY` drives `findSkillForSlash()` and `extensionsSummary()` through `skillRank()`, which ranks unknown sources LAST (999, never -1 ahead of `project`). `extensionsSummary(snapshot, { maxSkills = 40, cli })` sorts enabled skills by priority, dedupes by slug and drops the skills that `cli` loads natively (`NATIVE_SKILL_SOURCES`) BEFORE slicing to `maxSkills`; `cli: null` (the Queen) stays unfiltered, and the orchestrator memoizes one summary per CLI per turn (`getExtensions({ project, cli })`) so each worker bee's brief matches its own CLI (`itemBriefFor()`). Reach badges come only from `computeReach()` (`native` / `bridged` only for a hash-equal `SKILL.md` copy / `none`, labelled `accountScope: "Default account"`), and 1-click Share (`POST /api/cli-plugins/share`) bridges one portable `SKILL.md` through `planBridge()` / `applyBridge({ skillIds })`, never overwriting a different existing skill.
- Safe-Wrapper: `buildClaudeArgs()` in `server/runners.mjs` + `extensionsSummary()` / `computeReach()` in `server/extensions.mjs`

### PLG-04: Skill files are symlink-safe and skill ids never collide
- Applies-To: server/extensions.mjs, server/index.mjs
- Guard: skill_files:symlink-safe-unique-skills
- Rule: `server/extensions.mjs` reads a `SKILL.md` only through `safeSkillFile(root, skillDir)`: neither the skill folder nor the file may be a symlink / junction / reparse point (`fs.lstatSync().isSymbolicLink()`) and the canonical `fs.realpathSync` of the file must stay inside the canonical skills root. Bridge skill writes go through `safeBridgeDest(skillsDir, dest)` in `planBridge()` and again right before `writeAtomic()` in `applyBridge()` (no existing symlinked component, realpath containment). Skill ids stay collision-free: a folder whose name already is its slug keeps its historical id, and any other folder slugifying to the same id (`a.b` vs `a-b`) gets a deterministic `+<8 hex>` folder tag; `POST /api/cli-plugins/share` bridges strictly ONE exact matched record (409 when an id is ambiguous) and `planBridge({ skillIds })` throws on an ambiguous id.
- Safe-Wrapper: `safeSkillFile()` + `safeBridgeDest()` in `server/extensions.mjs`

---

## Mechanism: Audio

Windows Volume Mixer branding (`src-tauri/src/audio_branding.rs`) renames only our own audio sessions, driven by
Core Audio events on one MTA worker thread. Spoken replies (Edge Online / OpenAI TTS / Kokoro / Piper / Windows Built-in)
stream sentence by sentence and must never clip, truncate or stall (AUD-06, AUD-09, AUD-10).

### AUD-01: Volume Mixer branding is event-driven
- Applies-To: src-tauri/src/audio_branding.rs, src-tauri/src/lib.rs
- Guard: audio:event-driven-no-poll
- Rule: Branding reacts to `OnSessionCreated` on every active render endpoint plus `IMMNotificationClient` rescans; no polling timer (`thread::sleep`, `recv_timeout(Duration…)`), no default-endpoint-only scan (`GetDefaultAudioEndpoint` is allowed ONLY inside `open_anchors()` for the AUD-07 silent anchors).

### AUD-02: COM audio callbacks never block
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:callbacks-only-post
- Rule: `IAudioSessionNotification` / `IMMNotificationClient` / `IAudioSessionEvents` callbacks only post a message to the worker channel; never rename, lock a mutex or walk processes on the audiosrv thread.

### AUD-03: Only our own process tree is touched
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:own-tree-only
- Rule: A session is renamed only after `session_is_ours()` proves its PID is in our own process tree, with creation times guarding against PID reuse.

### AUD-04: The audio worker never panics or spawns
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:worker-never-panics
- Rule: Non-test audio code has no `.unwrap()`, `.expect(` or `Command::new`, runs inside `catch_unwind`, and balances `CoInitializeEx` with `CoUninitialize`.

### AUD-05: Single-audio-source arbitration stays separate and conflict-only
- Applies-To: web/audio_focus.js, web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: audio:single-source-separate
- Rule: One-audio-source playback arbitration (`web/audio_focus.js`) stays strictly separate from Volume Mixer COM branding (`audio_branding.rs`), registers the incoming owner BEFORE invoking `stopSpeech()` (no synchronous reentrancy), and `MEDIA_PAUSE_JS` only pauses unmuted playing media (`!el.muted`) so muted videos never conflict with audible tabs.
- Safe-Wrapper: `createAudioFocus()` in `web/audio_focus.js`

### AUD-06: Voice output level only taps audio that already plays
- Applies-To: web/voice_level.js, web/voice.js, web/app.js, web/honeycomb_head.js
- Guard: audio:output-level-tap-only
- Rule: The AI Head lip-sync level (`voice.getOutputLevel()`) comes from `createOutputLevelMeter()` in `web/voice_level.js`, which never creates a sound of its own (no `createOscillator`, `createBufferSource`, `new Audio(` or `speechSynthesis.speak`): GPT Voice's remote stream is measured analyser-only (`tapStream()`, never connected to `destination`), each OpenAI / Edge / Kokoro / Piper sentence `<audio>` is routed element -> `AnalyserNode` -> `destination` only when the context is running (`tapElement()`, else it plays untapped), and the Windows voice drives a decaying word-boundary envelope (`pulseWord()` from `onboundary`). `web/app.js` feeds `head.setAudio()` from that level per frame - never a hardcoded constant. `reset()` (Stop / cancel) schedules the same idle `AudioContext.suspend()` (`scheduleIdleSuspend()`, `IDLE_SUSPEND_MS`) as a released tap, and a new tap / `prepare()` clears it, so a stopped voice never leaves the context running. v2.4.3: `tapElement()` is transactional — `makeAnalyser(c)` is built BEFORE `createMediaElementSource(el)` captures the element, and if routing fails after the capture the source is wired straight to `c.destination` (or the tap is returned `.broken` and `web/voice.js` `playUrl()` plays a fresh untapped `<audio>`; a routed context that is no longer running fails open the same way). `scheduleIdleSuspend()` keeps the in-flight `suspend()` as `suspendPromise`, and `prepare()` cancels the idle timer and AWAITS it before resuming, so a new sentence never routes into a suspending context. A `prepare()` that cannot resume (no user gesture, e.g. Auto-Read Aloud) caches `noGestureVerdict` until the next `pointerdown` / `keydown` or `onstatechange` → `"running"`, so later sentences never stall on the bounded wait; `speak()` / `readAloud()` start `outLevel.prepare()` concurrently with sentence 1 synthesis.
- Safe-Wrapper: `createOutputLevelMeter()` in `web/voice_level.js`

### AUD-07: Volume Mixer keeps our icon and both sliders permanently
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:mixer-icon-and-anchors
- Rule: `SetIconPath` gets a real standalone `.ico` (`include_bytes!("../icons/icon.ico")` written once, atomically, to `<dataDir>\hivemind-mixer.ico` by `ensure_mixer_icon()`; only if that fails the `"<exe>,0"` fallback, never with a `\\?\` prefix), because `"<exe>,0"` left the Edge logo in the Windows 10 Settings mixer and EarTrumpet. Every session we brand gets an `IAudioSessionEvents` watch whose `OnDisplayNameChanged` / `OnIconPathChanged` / `OnGroupingParamChanged` only post `Msg::Rebrand` (Chromium overwrites the brand after `OnSessionCreated`) and whose `OnSessionDisconnected` / expiry posts `Msg::Forget`; `Brander::drop` unregisters every watch. `open_anchors()` holds two silent anchor sessions (Main + Browser, `ANCHOR_KINDS`) on the default render endpoint: `IAudioClient::Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, mix format, Some(&group guid))`, the `WAVEFORMATEX` freed with `CoTaskMemFree`, branded through `GetService::<IAudioSessionControl>()`, NEVER `Start()`ed (zero CPU, zero audio), reopened when the default endpoint changes and released in `Brander::drop` before `CoUninitialize`.
- Safe-Wrapper: `mixer_icon_path()` + `open_anchors()` in `src-tauri/src/audio_branding.rs`

### AUD-08: Volume Mixer anchors recover on the same device
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:anchor-same-device-recovery
- Rule: An anchor session that disconnects or expires on the SAME default render endpoint (audio service restart, sample-rate change, exclusive-mode takeover) is reopened at once: `Msg::Forget` goes through `forget_and_recover()`, which drops that anchor slot and calls `open_anchors()`; `open_anchors()` also drops anchors whose session reports `AudioSessionStateExpired` and asks the pure `AnchorRecovery::plan()` (`Keep` / `ReopenAll` on a new endpoint / `ReopenMissing` on the same one / `Defer` / `GiveUp`), so it never returns early just because the endpoint id is unchanged. Same-device reopens back off (`ANCHOR_REOPEN_BASE_MS` doubling, capped at `ANCHOR_REOPEN_MAX_BACKOFF_MS`) and stop after `ANCHOR_REOPEN_MAX_ATTEMPTS` until the next device event (`rescan()` resets them; anchors healthy for `ANCHOR_REOPEN_HEALTHY_MS` count as fresh), with no timer or poll (AUD-01), so a dead audio service never busy-spins. Unit-tested by `same_device_anchor_reopens_after_disconnect_with_backoff_and_cap`.
- Safe-Wrapper: `AnchorRecovery` + `forget_and_recover()` in `src-tauri/src/audio_branding.rs`

### AUD-09: Edge Online speaks only complete clips, with one server retry budget and real cancellation
- Applies-To: server/edge_tts.mjs, server/voice.mjs, server/index.mjs, web/voice_engines.js, web/voice.js
- Guard: audio:edge-tts-complete
- Rule: `edgeSynthesize()` resolves ONLY after a `Path:turn.end` text frame for the current `X-RequestId` (or one without the header) with non-empty audio (`sawTurnEnd`); a `ws.onclose` / `ws.onerror` before that — judged after every earlier frame, Blob frames decoded in order — rejects `{ truncated: true }` and never resolves the partial chunks, an empty turn is rejected, and each attempt has an idle timer (`EDGE_IDLE_TIMEOUT_MS`) plus a total timeout (`EDGE_ATTEMPT_TIMEOUT_MS`) that settle once, detach the handlers and close the socket. An `AbortSignal` closes the socket at once and rejects `{ aborted: true }` (never truncation, never retried). It returns timing `metrics` only (`handshakeMs`, `firstByteMs`, `totalMs`, `attempts`) and never logs the spoken text. `server/voice.mjs` `edgeWithRetry()` owns the SINGLE retry budget (`EDGE_MAX_ATTEMPTS` = 2 fresh connections, transient failures only, inside `EDGE_TTS_DEADLINE_MS`), keeps structured errors (`needsKey`, `needsDownload`, `fallback`) and the v2.2.1 privacy rules (OpenAI runtime errors never forward to Edge, offline engines never fall back online). `POST /api/voice/tts` aborts through `res.on("close")` gated by `!res.writableFinished` (never `req.on("close")`). In the browser every `/api/voice/tts` fetch carries the streamer's per-sentence `AbortSignal` (cancel / Stop / switch abort it), the same failing Edge sentence is never retried client-side: one failure speaks just that sentence with the fallback engine (`"fallback"`), and only `TTS_SWITCH_AFTER_FAILURES` (2) consecutive or permanent failures switch the rest of the reply. Speech starts sooner because `splitSentences()` splits an over-100-char first sentence at a clause boundary 35–100 chars in, and `onFirstAudio()` fires on the real `"playing"` / utterance `start` event (`markPlaying()`).
- Safe-Wrapper: `edgeSynthesize()` in `server/edge_tts.mjs` + `edgeWithRetry()` in `server/voice.mjs` + `createTtsFailurePolicy()` in `web/voice_engines.js`

### AUD-10: The Windows voice speaks short, generation-aware chunks with a non-replaying watchdog
- Applies-To: web/voice_engines.js, web/voice.js
- Guard: audio:windows-speech-robust
- Rule: The Windows Built-in voice speaks through `createWindowsSpeaker()` only: text is cut into `windowsSpeechChunks()` of at most `WINDOWS_CHUNK_MAX` (160) characters at clause / word boundaries (Chromium silently cuts long utterances); after any `cancel()` it settles (one task tick, then polls `speechSynthesis.speaking` for up to `WIN_CANCEL_SETTLE_MS`) before `speak()`, so sentence 1 is not dropped as `interrupted`. `interrupted` / `canceled` count as success ONLY when the generation moved on (`gen !== speakGen`, an intentional Stop / switch); an unexpected one is retried once only if `onstart` never fired, and after `onstart` the chunk advances without repeating words. A progress watchdog (no `onstart` within `WIN_START_WATCHDOG_MS`, or no `onend` within `estimateSpeechMs()` + `WIN_END_SLACK_MS`) cancels and advances, never replaying started speech; no `pause()` / `resume()` keep-alive hacks.
- Safe-Wrapper: `createWindowsSpeaker()` in `web/voice_engines.js`

### AUD-11: The speaker echo guard is derived and one reconcileMic() reopens the hands-free mic
- Applies-To: web/voice.js
- Guard: audio:mic-reconcile-derived-guard
- Rule: `createSpeakerEchoGuard({ isPlaying })` derives active speaking state live from playback handles (`streamer || curAudio || curUtter || audioOut`) with NO stored `speaking` boolean that can latch shut forever. One idempotent `reconcileMic()` is the sole path that re-enables the hands-free track or restarts the recognizer after playback/thinking/tail; every site that clears `audioOut` or `streamer` (including `teardownRealtime()`, `stopSpeaking()`, `onDone`, `response.done`, and `submitLocal`) reaches `reconcileMic()`, and every capture callback checks `echoGuard.isBlocked()`.
- Safe-Wrapper: `createSpeakerEchoGuard()` + `reconcileMic()` in `web/voice.js`

---

## Mechanism: Startup & Updates

### STU-01: The backend server starts hidden
- Applies-To: src-tauri/src/lib.rs
- Guard: startup_updates:server-spawn-hidden
- Rule: The shell starts the Node server with `CREATE_NO_WINDOW`, so no console ever appears at launch.

### STU-02: Update installers run silent and hidden
- Applies-To: src-tauri/src/lib.rs, src-tauri/src/handoff.rs
- Guard: startup_updates:installer-silent
- Rule: A staged update installer runs with `/S` and `CREATE_NO_WINDOW`, bounded by a timeout, and the new version receives the same `webview_args()` through the handoff environment.

### STU-03: Installers never delete user data recursively
- Applies-To: src-tauri/nsis/**
- Guard: startup_updates:installer-no-recursive-delete
- Rule: NSIS scripts never use `RMDir /r` or wildcard `Delete`, and never delete `%APPDATA%\HivemindDesktop` on upgrade or uninstall.

### STU-04: The launch reveal waits on a bounded ready gate
- Applies-To: web/reveal_gate.js, web/app.js, web/reveal.js
- Guard: startup_updates:reveal-gate-bounded
- Rule: The reveal gate waits for every initial panel with `Promise.allSettled` and a hard deadline, so one failing or slow panel can never abort or hang launch.

---

## Mechanism: Settings

### SET-01: Hardware acceleration defaults on
- Applies-To: server/state_store.mjs, src-tauri/src/lib.rs
- Guard: settings:hw-accel-default-on
- Rule: `settings.hardwareAcceleration` defaults to `true` in the store and in the shell (`unwrap_or(true)`); never mask a compositing bug by forcing software rendering.

### SET-02: GPU compositing is only disabled by the user's setting
- Applies-To: src-tauri/**, src-tauri/tauri.conf.json
- Guard: settings:gpu-off-only-by-setting
- Rule: `--disable-gpu-compositing` appears only in the `WEBVIEW_ARGS_NO_GPU` constant chosen when the user turns Hardware Acceleration off; never in `tauri.conf.json` or any other non-test code.

### SET-03: Per-aspect-ratio layouts follow the user
- Applies-To: web/flex_tree.js, web/app.js, web/flex_dock.js
- Guard: settings:aspect-layout-forks-on-edit
- Rule: Other aspect ratios (`32:9`, `21:9`, `9:16`, `Narrow`) start identical to the user's own `16:9` layout (no hardcoded presets); the first edit in another aspect ratio forks and saves that ratio's own profile, leaving the others untouched.
- Safe-Wrapper: `forkAspectProfileOnEdit()` in `web/flex_tree.js`

### SET-04: Close button hides to system tray by default
- Applies-To: server/state_store.mjs, src-tauri/src/lib.rs, web/app.js, web/settings_modal.js
- Guard: settings:close-to-tray-default-on
- Rule: `settings.closeToTray` defaults to `true` in the store, the shell (`unwrap_or(true)`) and the web UI (read as `!== false`, never `=== true`), so the window's × button (close) hides Hivemind to the system tray while the tray / menu **Exit** fully quits; there is no one-time migration that forces existing installs off — only the user's own Settings toggle turns it off, and that choice is always kept.

### SET-06: The custom voice models folder is machine-local, validated, busy-locked and never silently falls back to C:
- Applies-To: server/voice_models.mjs, server/voice.mjs, server/index.mjs, server/backup_sync.mjs, web/settings_modal.js, web/storage_panel.js
- Guard: settings:voice-models-dir-safe
- Rule: A custom offline voice models folder is stored ONLY in the machine-local `<dataDir>/machine_local.json` (`MACHINE_LOCAL_FILE`, listed in `BACKUP_MACHINE_LOCAL`, so it is never exported or restored) and projected into `GET /api/voice/models` (`modelsDir: { dir, state: "default" | "ok" | "missing" | "unwritable" }`) and Settings › Storage & Cleanup (linked from Settings › Voice). `createModelManager({ modelsDir })` takes ONE getter (`() => resolveModelsDir()`) shared with the Sherpa `runtimeDir` thunk. A `"missing"` / `"unwritable"` folder BLOCKS new downloads with `MODELS_DIR_UNAVAILABLE_ERROR` ("Models folder unavailable — reconnect drive or reset to default"), at click time and again when a queued job starts — never a silent download onto C:. `POST /api/voice/models/dir { path, migrate = true }` (or `{ reset: true }`) goes through `validateModelsDirPath()` (rejects UNC, drive roots, `%WINDIR%`, the install folder, anything inside `<dataDir>`, `..` traversal and any junction / symlink component), is serialized by `modelsDirSwitching`, answers 409 while a download / extraction (`voiceModels.busy()`) or Sherpa TTS / STT call (`voice.sherpaBusy()`) runs, and stops the Sherpa worker first (Windows DLL locks). `switchModelsDir()` adopts only models whose real files validate (`validateInstalledModel()`, never a marker alone); with `migrate` it copies each installed catalog subfolder into `<dest>/<id>.hmd-migrating`, verifies file counts and sizes, renames it into place, commits `machine_local.json` durably, and ONLY THEN removes the known owned catalog subfolders (`MODEL_SUBFOLDERS`) from the old folder; "Switch only" leaves the old folder untouched. Unrelated files in either folder are never touched.
- Safe-Wrapper: `validateModelsDirPath()` + `switchModelsDir()` in `server/voice_models.mjs`

### SET-07: A click on a chat picture opens it full-window
- Applies-To: web/link_click.js, web/app.js, server/state_store.mjs
- Guard: local_image:image-click-lightbox
- Rule: `LINK_CLICK_DEFAULTS.image` is `"lightbox"`. The Side Panel default of v2.3 was written into saved settings, so v2.8.4 moves a saved `"side_panel"` to the viewer once, judged on the raw saved value before defaults are merged; `settings.linkClickLightboxV284` is stamped on every start, fresh installs included, and saved, so a Side Panel the user picks afterwards stays. The marker lives inside `settings` (works in SQLite and JSON storage) and is never counted as a repair (DAT-10). A picture that is missing or blocked closes `#lightbox` and shows an error toast.
- Safe-Wrapper: `linkClickAction()` in `web/link_click.js`

### SET-05: Provider labels and colors have a single source
- Applies-To: server/providers_meta.mjs, server/appearance.mjs, server/discovery.mjs, server/index.mjs, web/api.js, web/customizer.js, web/app.js
- Guard: settings:provider-table-single-source
- Rule: Provider display labels and colors live only in `server/providers_meta.mjs`; `server/appearance.mjs` and `server/discovery.mjs` import it, `GET /api/state` ships it as `providerMeta`, and `web/api.js` / `web/customizer.js` fill their live maps through `setProviderMeta()` — never a second hardcoded color or name map that can drift.
- Safe-Wrapper: `providerMetaPayload()` in `server/providers_meta.mjs` + `setProviderMeta()` in `web/api.js`

---

## Mechanism: Workers

### WRK-01: Prompts travel over stdin, never argv
- Applies-To: server/subprocess.mjs, server/runners.mjs
- Guard: workers:prompt-stdin-only
- Rule: Prompts and other free text reach CLIs through stdin; `cmdQuote()` rejects shell metacharacters and newlines for `.cmd` shim arguments.
- Safe-Wrapper: `cmdQuote()` in `server/subprocess.mjs`

### WRK-02: Coding bees receive their matching design rules
- Applies-To: server/orchestrator.mjs, server/design_rules.mjs
- Guard: workers:design-rules-injected
- Rule: Every code/fix/build/test bee brief includes `resolveDesignRulesForTask()` output: only the rules whose `Applies-To` or mechanism keywords match its files and task, with a compact pointer when nothing matches.

### WRK-03: Fix bees leave regression protection
- Applies-To: server/orchestrator.mjs, server/design_rules.mjs, server/wave_planner.mjs
- Guard: workers:fix-guard-gate
- Rule: When a `fix` bee finishes in a project with `docs/DESIGN_RULES.md`, the completion audit flags it unless it changed `docs/DESIGN_RULES.md` or `tests/guards/`, or gave `NO_NEW_GUARD_REASON: <why>`.

### WRK-04: Every automatic rule has a registered guard
- Applies-To: docs/DESIGN_RULES.md, tests/guards/**
- Guard: doc_sync:rules-have-guards
- Rule: Each non-`MANUAL` rule's `Guard:` id is registered in a `tests/guards/<stem>.guard.mjs` `guardMeta.rules` list whose file stem matches the id prefix.

### WRK-05: Every guard check is documented
- Applies-To: docs/DESIGN_RULES.md, tests/guards/**
- Guard: doc_sync:checks-documented
- Rule: Every check id a guard module registers appears as a `Guard:` line in this document (no orphan checks).

### WRK-06: MANUAL rules stay capped at 5
- Applies-To: docs/DESIGN_RULES.md
- Guard: doc_sync:manual-cap
- Rule: At most 5 rules project-wide may use `Guard: MANUAL`; anything checkable gets a real guard.

### WRK-07: Rules follow the shared contract format
- Applies-To: docs/DESIGN_RULES.md
- Guard: doc_sync:contract-format
- Rule: Every rule sits under a `## Mechanism:` section with a unique `### <RULE-ID>: <Title>` heading and non-empty `Applies-To:`, `Guard:` and `Rule:` lines. An optional `Exceptions:` line lists predicate ids of `PREDICATES` in `server/methods.mjs`, separated by `;`, each with its meaning in brackets; WRK-23 and MTH-01 to MTH-08 must have one.

### WRK-08: Pre-ship checklist
- Applies-To: src-tauri/**, web/**, server/**, scripts/**
- Guard: MANUAL
- Rule: Before shipping, answer the GPU-00 gate, run `node scripts/run_guards.mjs`, `node --test tests/v131_gpu_design_rules.test.mjs`, `cargo test` in `src-tauri/` (0 warnings), `node scripts/check.mjs` and `node scripts/tdz_audit.mjs`, and never commit personal usernames, local user paths or private repository names into this public repo.

### WRK-09: Check, build, CI and release gates run the guards first
- Applies-To: scripts/run_guards.mjs, scripts/check.mjs, scripts/test_tiers.mjs, scripts/publish_release.mjs, package.json, src-tauri/tauri.conf.json, .github/workflows/**
- Guard: gates:run-guards-wired
- Rule: Local checks (`scripts/check.mjs`), npm test/build scripts, Tauri `beforeBuildCommand`, GitHub CI workflows, and the publish path of `scripts/publish_release.mjs` all run `node scripts/run_guards.mjs` first (via `runGuardsGate()` in Node scripts) and stop on a non-zero exit so regressions are physically blocked before shipping. v2.4.5: `npm test` (`package.json` `scripts.test`) stays the ONE registry of every suite; the `test:fast` / `test:integration` / `test:browser` scripts run `node scripts/test_tiers.mjs <tier>`, which fails on any `tests/*.test.mjs` missing from `scripts.test` (`registrationProblems()`), gates on `runGuardsGate()` before `node --test`, splits the registered list into disjoint tiers (guard suites pinned to `fast`; suites that start real HTTP / peer-sync / remote-gateway listeners — `create*Server()`, `.listen()` — are `integration`) and runs the headless Chrome tier with `--test-concurrency=1`. `npm run test:all` (`test_tiers.mjs all`) is the full-suite runner: one guard gate, then every tier through `spawnSync()` argument arrays (never a shell, so no `cmd.exe` 8,191-character limit).
- Safe-Wrapper: `runGuardsGate()` in `scripts/run_guards.mjs` + `tierFiles()` / `registrationProblems()` in `scripts/test_tiers.mjs`

### WRK-10: Worktrees are removed only through the non-empty guard
- Applies-To: server/git_worktrees.mjs, server/orchestrator.mjs
- Guard: workers:safe-worktree-remove
- Rule: Automatic cleanup in `server/orchestrator.mjs` removes worktrees only through `worktrees.removeSafe()`, which inspects `diffStat()` first and refuses to remove non-empty or uninspectable worktrees unless `forceDiscard: true` is explicitly passed.
- Safe-Wrapper: `worktrees.removeSafe()` in `server/git_worktrees.mjs`

### WRK-11: Writable runs never silently fall back to unisolated main writes
- Applies-To: server/orchestrator.mjs
- Guard: workers:no-unsafe-main-fallback
- Rule: When an isolated worktree is required (or a retry resets its worktree) and `worktrees.create()` fails, refuse falling back to `worktree = null` writing straight into the main project folder; writable Direct runs also acquire `activeProjectWrites` to serialize against concurrent main-folder writers.

### WRK-12: Whole-plan Start Work auto-advances only behind explicit safety gates
- Applies-To: server/orchestrator.mjs, server/index.mjs, server/state_store.mjs, web/app.js
- Guard: workers:plan-run-gated
- Rule: The Start button and the Start Work timer both go through ONE entry point (`POST /api/planned/start-run` → `startPlanRun()` → `orchestrator.startPlanRun()`) with ONE shared wave prompt (`planRunPrompt()`); one persisted per-project `planRun` record lives in the state store. Auto-advance happens only in the orchestrator's turn-exit hook (`planTurnExit()` → `advancePlanRun()` from the `handleMessage` / `decide` `finally`) and only when the protocol is Normal / Full Tilt, the turn ended cleanly (not stopped, not an error), no plan approval / question / permission card waits (never auto-approved), the thread is not quota-paused and no update hold is active. It stops after `PLAN_RUN_MAX_ZERO_PASSES` (2) passes in a row without checklist progress or `PLAN_RUN_MAX_ATTEMPTS` (3) attempts on one wave; Wind Down parks it (Start resumes), End Now and an explicit chat Stop clear it, an error turn stops it with a notice, Start armed behind a card or an unrelated busy turn records `attemptsOnWave: 0` so that turn's exit dispatches pass #1 cleanly (`firstPass`, never a burned attempt and never stopped by the unrelated turn's error), denying a permission card reconciles the run through `reconcilePlanRunAfterDenial()` (once no card is left it becomes `stopped` with a "permission denied … click Start to continue" reason and a chat notice, never wedged in `waiting`), and an app restart loads every armed run as `paused_on_restart` (`active: false`) so no bee is ever spawned on boot.
- Safe-Wrapper: `orchestrator.startPlanRun()` + `planRunPrompt()` in `server/orchestrator.mjs`

### WRK-13: Routing follows Model Controls order
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/grammar.mjs
- Guard: workers:router-order-only
- Rule: Automatic routing in `server/router.mjs` picks the FIRST capable, eligible, non-SAVE seat with headroom in the user's Model Controls drag order: `groupOf()` never demotes a BURN / NORMAL seat on the weekly pace line (`weeklyDelta`), and `pickForTask()` never re-orders `CHEAP_TASKS` (read / research / summarize / boilerplate) through a local → budget → pool tier cascade. Only these may move a pick: the SAVE lock, exhausted caps (98 % hard cap, 85 % Claude 5h worker reserve), capability matching (`SPECIALIZED_TASKS`), the consumer `claude.exe` concurrency-full spill to the next seat, the opt-in `preferSafePoolsForLoops` loop bias, and manual `/g /o /a /f /n /q` overrides. v2.8.4: an `image_gen` task whose image seat is missing, busy or cooling down (HST-12) goes to the first writable seat in this order while the generator on this PC is ready (WRK-25), because any bee can use its helper CLI. v2.6.0: one narrow exception, for Hive Studio Department Leads only: `pickLead()` in `server/router.mjs` prefers a seat on a different quota pool than the active Queen, then follows the same drag order (HST-08). v2.8.0: second exception, Studio only and switchable with `settings.specialtyRouting`: a department's Lead and bees try the seats of its specialty first, under the same SAVE, cap and concurrency rules, then this order (HST-11). Work without a department never has a specialty. `queenOnly` (Fable) is never reached by drag order: a bee runs on it only when its task names it (`provider: "fable"` from the Queen or a Lead, `/f`), never by a specialty, and it stops at the 85 % Claude 5h worker reserve like every other Claude seat. A bee's `review` / `plan` / `queen` task is routed as `code` (`beeTaskType()`), because the Queen's own route skips the protocol gate and uses the 98 % cap. A `read` / `audit` item that names Fable goes there; every other scout item stays on the Scout slot, whatever seat it names.

### WRK-14: Saved workflows run and schedule through the existing engines only
- Applies-To: server/workflows.mjs, server/scheduler.mjs, server/v2_routes.mjs, server/index.mjs, web/v2_options_panel.js
- Guard: workers:workflows-one-engine
- Rule: `POST /api/v2/workflows/:id/run` goes through `executeWorkflowRun()`, which records the run in `workflow_runs.json` (idempotent `beginRun()`), then submits every expanded step IN ORDER through the orchestrator's normal `submitMessage()` path (protocol, SAVE, permission cards and guards apply as for typed chat); a run settles `done` only when its thread is idle with an empty queue (`failed` on timeout / app restart). Workflow schedules are ordinary `server/scheduler.mjs` tasks carrying `workflowId` (run via the injected `runWorkflow` hook, listed in the Scheduled panel) — `server/workflows.mjs` owns no timer and nothing calls `dueWorkflows()`, so there is exactly one scheduler daemon.
- Safe-Wrapper: `executeWorkflowRun()` in `server/workflows.mjs` + `runWorkflow` in `createScheduler()`

### WRK-15: /batch dispatches only after an explicit preview approval
- Applies-To: web/app.js, web/composer_menu.js, server/orchestrator.mjs, server/index.mjs, server/v2_routes.mjs
- Guard: workers:batch-preview-gated
- Rule: Sending `/batch …` from the chat box first calls `POST /api/v2/batch/preview` (plans only, `executed: false`) and shows the in-flow Batch Preview card (sub-tasks, predicted providers, Run Batch / Cancel); only Run Batch re-sends the unchanged text with `batchApproved: true`. `server/index.mjs` forwards `batchApproved` only for text that starts with `/batch`, and the orchestrator fans a batch out only in Turbo or when `options.batchApproved === true` in a non-read-only chat.
- Safe-Wrapper: `openBatchPreview()` in `web/app.js` + `batchPreviewCardHtml()` in `web/composer_menu.js`

### WRK-16: One-click worktree previews run only validated allowlisted commands
- Applies-To: server/worktree_preview.mjs, server/v2_routes.mjs, web/app.js
- Guard: workers:preview-allowlisted
- Rule: The Diffs panel Preview button sends no command: `detectPreviewCommand()` picks the worktree's own `npm run dev|start|preview|serve` script (`PREVIEW_SCRIPT_NAMES`) and only returns it when `validatePreviewCommand()` passes; `POST /api/v2/previews/start` re-validates the final `cmd` / `args` before `spawnHidden()`, rejects UNC / non-existent folders, and every preview is stopped by Stop, `previews.stopAll()` on `v2.close()`, or its own exit.
- Safe-Wrapper: `detectPreviewCommand()` + `validatePreviewCommand()` in `server/worktree_preview.mjs`

### WRK-17: Agy runs use stream-json and threads keep warm Queen sessions
- Applies-To: server/runners.mjs, server/context_meter.mjs, server/orchestrator.mjs
- Guard: workers:agy-stream-json-and-warm-session
- Rule: `buildAgyArgs()` passes `--input-format stream-json --output-format stream-json` (never `--input-format text`, whose ~64 KB scanner cut off the trailing user message) and the agy run writes exactly one NDJSON user event on stdin (`agyStdinLine()`: `{"event":"user","message":{"role":"user","content":<prompt>}}` + newline), so `CLI_PROMPT_MAX_BYTES.agy` stays >= 180 KB (256 KB). v2.8.0: a read-only run also passes `--mode plan` (agy itself then refuses file writes while its read tools work) next to `AGY_READONLY_SETTINGS`; a writable run never does, and only `provider.agyPlanMode === true` adds it: a build whose `--help` does not list `plan` as a value of `--mode` itself, or whose probe failed, keeps the old arguments, because an older build exits on the unknown value. A failed probe is asked again after `AGY_PLAN_RETRY_MS`. `runQueenUnlocked()` routes every fast turn through `preferWarmQueenTier()`: a thread whose latest Queen reply came from a warm resumed Deep Queen session stays on it instead of cold-switching to a Fast Coordinator with no warm session there (a brand-new thread, or one already warm on the coordinator, keeps the fast tier). `buildQueenContext()` never drops the newest `RECENT_TURNS_KEPT` turns while static boilerplate stays: when the byte cap is tight it first trims the thread index, then skill summaries, before packing history.
- Safe-Wrapper: `agyStdinLine()` in `server/runners.mjs` + `preferWarmQueenTier()` in `server/orchestrator.mjs`

### WRK-18: Test fixtures use placeholder repository owners
- Applies-To: tests/**
- Guard: workers:fixture-repo-owners
- Rule: Every `github.com/<owner>/` URL in `tests/**` uses only an explicit placeholder owner in `FIXTURE_REPO_OWNERS` (`your-org`, `example`, `other`, `k2-fsa`), so no real personal or private repository owner name can ever be committed into public test suites.
- Safe-Wrapper: `FIXTURE_REPO_OWNERS` in `tests/guards/workers.guard.mjs`

### WRK-19: Deep Queen is customizable and Queen/Coordinator fallbacks prefer native CLI runners over tool-less agy
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/setup_defaults.mjs, server/model_updater.mjs, server/state_store.mjs, web/settings_modal.js, web/bees_panel.js, web/app.js
- Guard: workers:queen-slot-and-native-fallback
- Rule: `TASK_MODEL_SLOTS` exposes `"queen"` alongside `"scout"` and `"coordinator"` so the Deep Queen model and effort (`settings.taskModels.queen`, default Opus 5.6 High) are customizable in Settings › Routing (`data-queen-model`, `data-queen-effort`, `data-queen-reset`) and forwarded through `orchestrator.mjs` (`pickForTask("queen", st, { queenSlot: this.queenSlot() })`, honoring `pick.model`, `pick.effort`, and explicit `null` as `NO_EFFORT`). Selecting Fable 5.2 routes strictly through `providers.fable` and never falls through onto `providers.claude` when `fable` is SAVE or capped; `blockedModels` from `applyModelOverlay()` prevents forcing `claude-opus-5-6` on `claude.exe < 2.1.340`. When a Deep Queen slot is SAVE, capped or unavailable, `pickQueen()` / `pickForTask("queen")` fallback tries native tool-capable CLI seats (`claude` -> `fable` -> `codex` -> other non-`agy` review seats) BEFORE falling back to headless tool-less `agy` (`gclaude` / `gemini`) as a warned last resort (`pick.warning` surfaced in `tierInfo.reason` and `out.warning`). `pickCoordinator()` spillover skips `isToollessQueenRunner()` seats (`agy`) while any native Queen-capable seat is alive, allowing warned `agy` Medium spillover only on Google-only / all-native-exhausted setups. `preferWarmQueenTier()` short-circuits `fastRunner === "claude" && deepRunner === "claude"` so default Sonnet routine turns work while cross-CLI WRK-17 warmth stays intact. Dispatched `review` and `plan` tasks and worker drag-order routing (WRK-13) remain unchanged.
- Safe-Wrapper: `pickQueen()` + `isToollessQueenRunner()` in `server/router.mjs` + `queenSlot()` in `server/orchestrator.mjs`

### WRK-20: GitHub README screenshots stay synced with feature releases
- Applies-To: README.md, docs/screenshots/**, scripts/publish_release.mjs, scripts/readme_gallery.mjs, scripts/v250_gallery_screenshots.mjs
- Guard: gates:release-readme-gallery
- Rule: Every `docs/screenshots/*` image referenced in `README.md` must exist on disk, `README.md` must have a section whose heading names the current `package.json` `vMAJOR.MINOR` series and that itself holds at least one existing screenshot (`hasSeriesShowcase()`; a mention elsewhere or an older section's picture does not count, and `### New in v2.7` also covers `v2.7.1`), and `scripts/publish_release.mjs` must run `readmeGalleryPreflight()` before publishing so no stable release can ship with stale GitHub screenshots or broken gallery links.
- Safe-Wrapper: `readmeGalleryPreflight()` in `scripts/publish_release.mjs` + `hasSeriesShowcase()` in `scripts/readme_gallery.mjs`

### WRK-21: Approving a permission never sends a running request twice
- Applies-To: server/orchestrator.mjs
- Guard: workers:permission-grant-only
- Rule: A card's retry payload re-sends the user's request only when that turn started nothing. As soon as a turn dispatches bees, starts a Studio job or any bee of its batch ran, its cards are offered with `noResend()` (web flags only, no text), so Allow just opens the gate: `retried: false` and an empty message queue. "Allow once" for web search then covers the next message (`webOnce`), and a plan run that waited on the card continues. Turns that dispatched nothing (web off, folder, protocol, read-only) keep the retry. Request Review keeps the retry until the plan is approved: `decideTurn()` then calls `grantOnly()`, which strips the text from that request's open cards and removes its already queued retry, matched by the exact text so no other request or user message is touched (an "Allow once" for web search moves to `webOnce`). A rejected plan, or an approved Studio job that did not start, keeps the retry.
- Safe-Wrapper: `noResend()` + `grantOnly()` + `offerPermissions()` / `respondPermission()` in `server/orchestrator.mjs`

### WRK-22: The thinking indicator lives exactly as long as Queen Bee's own run
- Applies-To: server/orchestrator.mjs, server/runners.mjs, web/app.js
- Guard: workers:queen-idle-clears-thinking
- Rule: When her part is over but the turn is not (bees take over, a failure review ends while siblings run, a Studio review ends), the server emits the `orchestrator` phase `queen_idle` through `queenIdle()`, and only when no Queen / Direct run of that chat is live. The UI clears the indicator on `done`, on `queen_idle` and when the thread stops being busy; only a new `start` / `queen` / `review` / `direct` event brings it back. A CLI that streams lines without an event of their own (agy tool progress) still counts as alive: `startRun()` sends at most one `alive` event per `ALIVE_EVENT_MS`.
- Safe-Wrapper: `queenIdle()` in `server/orchestrator.mjs` + `clearThinking()` in `web/app.js`

### WRK-23: Bees never pop up windows: engines, tools and browsers run headless
- Applies-To: server/headless_rules.mjs, server/orchestrator.mjs, server/studio.mjs, server/hill_verify.mjs, server/godot_capture.mjs
- Guard: workers:headless-no-popups
- Rule: The user works on the same PC, so every prompt that can start a program carries the No pop-ups rule from `server/headless_rules.mjs`, the only place its text lives: `NO_POPUP_RULES` in `launchWorker()`, in a fresh `runSteered()` relaunch (a resumed one gets `NO_POPUP_REMINDER`), in a fresh `directPrompt()` (Direct model chat and smart capability routing; a resumed session gets only the new message), in the Studio `workerPrompt()` and `leadFrame()` and in the Honey Climb and Ever-Buzz bee prompts; `LEAD_NO_POPUP_RULE` in `leadPlan()`, which also covers Honey Climb / Ever-Buzz check commands; `QUEEN_NO_POPUP_RULE` in `QUEEN_FORMAT`, which is sent on every turn. It names the switches for Godot, Unreal, Unity, Blender and browsers, and allows a visible window only when the user explicitly asks to launch, play or preview, or approves a headed test. Ask-first exception: when a test or GPU screenshot genuinely cannot be verified headless or needs the user's eyes or hands, a bee uses an offscreen backend or stops and asks ("Is it okay to launch a headed window for this next test?" plus what to check), Queen asks with `USER_QUESTIONS`, and the window opens only after approval. `validateVerifierCommand()` accepts Godot's bare headless switch for a Godot program only; hidden browsers stay refused. A new prompt builder for a bee must include it. The module is text only: no imports, no process. Capture carve-out: a proof picture the SERVER takes needs a real renderer, so `validateCaptureCommand()` refuses every switch that turns it off (`nonRenderingSwitch()`: the headless, NullRHI and nographics switches and dummy drivers) on top of everything `validateVerifierCommand()` refuses, shells and browsers included. It never applies to a bee's own commands.
- Safe-Wrapper: `NO_POPUP_RULES` in `server/headless_rules.mjs`
- Exceptions: `capture_ladder_rung` (the server's own proof capture with a real renderer); `approved_playtest` (a visible window the user asked for or approved)

### WRK-24: Every bee run ends: three watchdogs, one kill, one retry
- Applies-To: server/run_watch.mjs, server/runners.mjs, server/state_store.mjs, server/orchestrator.mjs, server/studio.mjs, server/headless_rules.mjs, web/settings_modal.js
- Guard: workers:run-watchdogs
- Rule: A run has three independent watchdogs and the first one wins: silence (`workerStallSec` / `queenStallSec`, any output resets it, `stallKind: "silence"`, `timedOut: false`), the passive-poll streak (`"poll"`) and the hard ceiling (`"deadline"`); the last two set BOTH `stalled: true` and `timedOut: true`. Output alone never proves progress: `createPollClassifier()` reads the raw CLI events before the parser drops repeated steps, and only another tool, command output never seen before, a finished command or the result calls `markProgress()`. Looking at or waiting for a running command (`manage_task` status, `schedule`, `command_status`, `BashOutput`, `wait`, a pure `sleep`, also inside a quoted shell call or a Codex `mcp_tool_call`) calls `markPoll()` when its answer brought nothing new, and so does an unchanged `ACTIVE` update; the start of such a look does neither, because its answer may arrive in the next chunk. Clocks and elapsed-time counters in its output are not news. Text, thinking and Claude's `stream_event` deltas and pings do neither. The ceiling is `workerMaxSec` (twice that for a heavy bee) or `queenMaxSec` for the roles queen, lead and council, chosen by `runCeilingMs()`; Direct chat has neither a ceiling nor a polling limit, and `spawnTracked()` defaults to none so a caller with its own timeout inherits nothing. Poll and ceiling count awake time with `createAwakeClock()` (never a raw `setTimeout` or `Date.now() - startedAt`; a gap longer than `sleepGap()` counts for nothing), from the real spawn or request, never from the queue. Every watchdog kill goes through `terminateRun()`, which claims the run synchronously, and a result, an exit and the user's Stop cancel all watchdogs; the tree is gone before the run settles. `treeKiller()` waits for the real `exit` (an `error` event of a started process is a failed kill, not an exit), tries twice and then settles with `killConfirmed: false`. A local model run aborts only its own request. `DEFAULT_SAFETY` exists in `server/runners.mjs` and `server/state_store.mjs` and both copies stay identical. `classifyWorkerFailure()` answers `"timeout"` before anything else: one corrective retry on the SAME provider with `hungRunFeedback()`, never a failover however that retry ends, never a sign-in prompt, a quota rest or a third Studio attempt (`STUDIO_TIMEOUT_ATTEMPTS`). A stalled or timed-out Lead's partial text is never read as a plan or report and never enters the department history. `lastTool` holds a command's first line without secret values or a file path, never other arguments. `NO_POPUP_RULES` tells every bee to cap the loops in its scripts.
- Safe-Wrapper: `terminateRun()` in `server/runners.mjs` + `createPollClassifier()` + `runCeilingMs()` in `server/run_watch.mjs`

### WRK-25: The local image generator is one validated program, one picture at a time
- Applies-To: server/local_image.mjs, server/index.mjs, server/orchestrator.mjs, server/router.mjs, server/capabilities.mjs, server/project_wizard.mjs, server/storage_hygiene.mjs, web/local_image_panel.js
- Guard: local_image:one-gpu-broker
- Rule: Only `createLocalImageService()` in `server/local_image.mjs` starts stable-diffusion.cpp, and `server/index.mjs` makes exactly one of it. The program is never started to find out whether it works: `validateInstall()` reads `config.json` (unknown fields are ignored) and looks at the four files it names. Each is a regular file whose real path lies inside the install folder; network, device, `..` and second-colon paths are refused from their text alone; an install inside a project, worktree or attachments folder is refused, because a bee could swap the program; the file name must be in `SD_CLI_BASENAMES`, never a `.bat` / `.cmd`. The folder is machine-local (`machine_local.json` `localImageGenDir`, like SET-06) and no personal path is in the source: `installCandidates()` tries well-known folder names only on drives that already hold a project, plus C:. An install found that way is only shown (`found`): it is used after the user presses Save, because anybody may be able to write to a drive's root. sd-cli reads `<lora:...>`, `<image:...>` and similar text inside a prompt as an order to load that file, so `cleanPrompt()` refuses more than 16,000 characters before it reads them, removes every such form in a bounded number of passes and then every `<` if one is still left; `buildSdArgs()` adds only clamped numbers and paths made by the server. Reference pictures arrive as bytes, are checked by their magic bytes and get staged as `attachments/limg_stage_<id>/ref_N`; the staging folder goes in `finally`. One picture renders at a time (queue of 8). It starts through `spawnHidden(..., { reapTree: true })` with a 16 KB output tail (never `execFile`, whose buffer the progress bar overflows) and ends by its time limit, Stop, a revoked token, an update hold or END NOW; the GPU is free only after the old process is confirmed gone. Heavy bees and local models count a running picture as heavy work and the other way round, but the asking bee's own heavy slot never blocks its picture. WIND DOWN, END NOW, an update hold and the Settings switch are asked on arrival, when a picture's turn comes and right before the program starts, so WIND DOWN lets only the picture that is being painted finish; while END NOW still tears things down (`endingNow`) nothing is admitted, whatever the protocol says by then. A hardware guard that throws or gives no clear answer is a no (`hardware_unavailable`), never a yes. While a bee waits, `noteRunProgress()` restarts its silence and poll watchdogs (WRK-24); its time limit is not moved. A paid image API never steps in for a free generator that failed, is busy, is switched off or rests: a chat shows the picker, the Guided Creator answers `paid_confirm` and its page asks. It is used without a question only when no free generator is set up, or when the page or the user named it. Under `node --test` no host folder is looked at and nothing real is started: tests inject `spawnImpl` and use temp folders.
- Safe-Wrapper: `createLocalImageService()` + `validateInstall()` + `buildSdArgs()` in `server/local_image.mjs`

### WRK-26: A bee's image token opens one route for one run
- Applies-To: server/local_image.mjs, server/local_image_cli.mjs, server/runners.mjs, server/index.mjs, server/orchestrator.mjs, server/studio.mjs
- Guard: local_image:bee-token-isolated
- Rule: Bees reach the generator only through `server/local_image_cli.mjs` and a 256-bit token that lives in memory (24 pictures, one at a time). `startRun()` mints it for a writable run with a worker id, never for a read-only one, passes only `HIVEMIND_IMAGE_*` names, and revokes it next to the browser token (BRW-04) when the run ends or fails to start; revoking also ends the picture that bee waits for. The token is checked again after the request body arrived (up to 40 MB) and once more in the step that starts the picture; the connection is watched from before the body is read. Tokens of all running and the last 200 ended bees are scrubbed like keys (two sets, so many ended ones never push out a live one), and `HIVEMIND_IMAGE_*` of an outer bee is never inherited. `x-hivemind-local-image-token` is valid on `POST /api/tools/local-image` and answers 401 everywhere else, and that route takes nothing else, not even `HIVEMIND_ACCESS_TOKEN`. The request holds a prompt, picture bytes and numbers; a path in it is never read. The CLI runs with the bee's own file permissions, reads `--ref` and writes `--output` itself, and talks to a loopback address only. `localImageCliHint()` is added only to writable runs while the generator is ready.
- Safe-Wrapper: `mintRunImageEnv()` in `server/runners.mjs` + `authenticate()` / `generateForToken()` in `server/local_image.mjs`

### WRK-27: Question boxes wait in line and never touch what the user types
- Applies-To: web/app.js, web/render_utils.js, server/orchestrator.mjs
- Guard: workers:question-queue
- Rule: The oldest open question keeps the box above the chat; newer ones only raise the "+N queued" counter in place. While the focus is inside the box and its card did not change, no redraw replaces it, not even a forced one. The cursor and typed text belong to one card and never move into another, input is ignored when the box still shows an older card, and a settled card never comes back from a late event or snapshot. The same holds for a changed answer: `resolvedAt` rises with every change, and the page keeps the card state with the higher `choiceRevision()`. A new question does not close a "Change answer" box, and the server accepts that change while only open cards follow. On the server an answer or permission retry goes ahead of ordinary messages and of work that resumes after an update, but behind earlier clicks (`queueCardReply()`, `queueBehindCardReplies()`), and another open card never holds it back. A question that is open, whose answer still waits in the queue, or that stands twice in one reply gets no second card, and every Queen prompt names the open ones (`openQuestions()`) in one line of at most `OPEN_QUESTIONS_MAX_BYTES`, so she does not ask them again.
- Safe-Wrapper: `renderChoiceDockFor()` + `shownChoice()` in `web/app.js`, `queueCardReply()` + `offerQuestions()` in `server/orchestrator.mjs`

### WRK-28: The GitHub page stays plain text, without emoji or icon characters
- Applies-To: README.md, CHANGELOG.md, docs/GITHUB_PAGE_GUIDE.md, scripts/plain_text_check.mjs, scripts/publish_release.mjs
- Guard: gates:github-page-plain-text
- Rule: `README.md`, `CHANGELOG.md`, `docs/GITHUB_PAGE_GUIDE.md`, release titles and release notes hold no emoji, pictograph, dingbat, shape or icon character, no private-use character, no emoji shortcode or HTML entity that GitHub turns into one (named entities work from an allowlist of print signs), and no unreadable bytes. Normal print signs stay allowed: dashes, middle dot, bullet, plain left / up / right / down arrows, multiplication sign, copyright, registered and trade mark. `scripts/plain_text_check.mjs` is the only checker. The guard runs it on the three files, and `scripts/publish_release.mjs` runs it through `plainTextPreflight()` on the title, the `--notes-file` text and the same files before any git or GitHub call, also with `--skip-git-check`. Write the name of a button, not its icon. `docs/GITHUB_PAGE_GUIDE.md` describes voice and structure.
- Safe-Wrapper: `plainTextProblems()` in `scripts/plain_text_check.mjs` + `plainTextPreflight()` in `scripts/publish_release.mjs`

---

## Mechanism: Hive Studio

Studio is an opt-in layer per project: Queen (tier 1) → persistent Department Leads (tier 2) → workers (tier 3). Models
plan and edit; the server owns permissions, folders, snapshots, launch counts and the stop order.

### HST-01: Studio off is identical to a project without Studio
- Applies-To: server/studio.mjs, server/orchestrator.mjs, web/bees_panel.js
- Guard: studio:off-is-identical
- Rule: Every Studio behaviour hangs on `studioOn(project)` (`project?.studio?.enabled === true`). With Studio off, `queenBlock()` returns `""` so the Queen's prompt is byte-identical, `DEPT_DISPATCH` in her reply is not read, and `beesHtml()` returns the same bytes for `studio` unset, `null` or `{ enabled: false }`.
- Safe-Wrapper: `studioOn()` in `server/studio.mjs`

### HST-02: Three tiers, and Studio markers in quoted text are inert
- Applies-To: server/studio.mjs, server/orchestrator.mjs, server/wave_planner.mjs, server/handoff_notes.mjs
- Guard: studio:depth-cap
- Rule: `enqueueTask()` is the only caller of `addTask()` and refuses any tier above `STUDIO_MAX_TIER = 3`; Studio workers and seats run with `noSubagents: true`, so a CLI cannot add a hidden tier 4. `neutralizeControlMarkers()` and `neutralizeHandoffMarkers()` disarm `DEPT_DISPATCH`, `DEPT_REPORT`, `DEPT_PROPOSE_CLIMB` and `SHARED_FILE_REQUEST` like every other control marker.
- Safe-Wrapper: `enqueueTask()` in `server/studio.mjs`

### HST-03: The user's words reach every tier unchanged
- Applies-To: server/studio.mjs, server/orchestrator.mjs, server/studio_store.mjs
- Guard: studio:directive-verbatim
- Rule: The server, never a model, copies the user's request into each Lead and worker prompt with `directiveBlock()` and its SHA-256. `launchWorker()`, `runSteered()` and `runLead()` call `verifyDirective()` on the FINAL prompt, after any clipping, and refuse the launch (`directiveRefusal()`) when the text is missing, shortened or edited.
- Safe-Wrapper: `directiveBlock()` + `verifyDirective()` in `server/studio.mjs`

### HST-04: One gate decides who may write where
- Applies-To: server/orchestrator.mjs, server/studio.mjs, server/index.mjs
- Guard: studio:one-writer-admission
- Rule: `worktreesAllowed(project)` is the only reader of `useGitWorktrees` in `server/orchestrator.mjs` and is always false for a Checkpointed project (`isInPlace()`), so no item, thread or rework option can open a worktree there; writers in one folder are serialized instead. One-click turn Undo (`revertCheckpoint()`) answers 409 on a Checkpointed project before it touches git, because it would also put back files the user edited meanwhile.
- Safe-Wrapper: `worktreesAllowed()` in `server/orchestrator.mjs`

### HST-05: Any number of departments
- Applies-To: server/studio*.mjs, web/studio*.js
- Guard: studio:no-dept-cap
- Rule: No code limits, shortens or enumerates departments: no count constant, no `departments.length` comparison with a limit, no `slice(0, n)` of the list and no `switch` or literal comparison on a department id. A project works with 0 or 30+ departments; in Full Tilt every independent one starts at once (only the orchestrator's slot pool and hardware guards limit the bees), and `SOFT_HINT_ABOVE` is only a hint.

### HST-06: Lead threads stay hidden and /api/state stays slim
- Applies-To: server/state_store.mjs, server/studio.mjs, server/studio_store.mjs, server/v2_routes.mjs
- Guard: studio:hidden-threads-and-slim-state
- Rule: Department threads (`kind: "dept"`) are filtered with `isUserVisibleThread()` out of `snapshot()`, `searchMessages()`, broadcasts and the question / permission cards. `getStudioSummary()` and `summary()` return names, counts and statuses only; waiting work (`activeJob.queuedTasks`) is a capped list of short titles plus its total; department memory, briefs and results are fetched on demand and never enter `/api/state` (DAT-08).
- Safe-Wrapper: `isUserVisibleThread()` in `server/state_store.mjs`

### HST-07: Checkpointed files are restored one by one, never by git
- Applies-To: server/scoped_snapshots.mjs, server/storage_hygiene.mjs, web/hill_card.js, web/bees_panel.js
- Guard: studio:safe-checkpointed-restore
- Rule: `server/scoped_snapshots.mjs` starts no process and has no `checkout` / `reset` / `clean` / `stash`. Paths with `..`, `:` (NTFS streams), drives or control characters are refused and links are found with `lstat`, never followed. `restoreSelectedFiles()` with an empty selection writes nothing. Each file is first copied to `rejected/` and verified, then replaced only while its live hash still equals the one the user reviewed. `pruneClosedSnapshots()` runs only in the automatic storage pass and removes copies only for jobs that are merged, kept, cancelled or orphaned (or a finished Ever-Buzz run), and only for ordinary bees that have ended, for over 14 days: the row becomes `pruned` first, open, parked and unknown owners keep everything, one unreadable manifest keeps every copy of its project, and it never overlaps a snapshot being saved. A restore holds the project's write claim, so it is refused while a bee is writing there. Every bee with a snapshot offers "Review changed files"; the 409 of one-click Undo names that button. Changes outside a department's folders are shown on the review card as a warning and are never put back automatically.
- Safe-Wrapper: `createScopedSnapshots()` in `server/scoped_snapshots.mjs`

### HST-08: Lead routing keeps quota caps, and jobs stop before processes do
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/index.mjs, server/studio_services.mjs, server/cycle_engine.mjs
- Guard: studio:lead-routing-and-stop-registry
- Rule: The automatic `pickLead()` skips SAVE seats and every quota pool at `LEAD_POOL_5H_CAP` (85 %), prefers another pool than the Queen's when the specialty (HST-11) does not decide, and never picks a tool-less `agy` seat by itself (it is only a visible suggestion). An `agy` seat counts as able to lead only when its own `--help` positively shows the read-only plan mode (`isPlanModeAgy()`: `agyPlanMode === true`; unknown is not enough). A `queenOnly` seat (Fable) leads only by a pin or a specialty, never by drag order or as a suggestion. A Lead the user pinned, Fable included, is an explicit choice: it is used above 85 % with a visible warning, while SAVE, the hard quota stops and the launch ceilings still apply. Every END NOW path calls `jobRegistry.stopAll("end_now")` before `killAll()`; an update hold and all three shutdown paths call `stopAll()` too, which writes the new status at once so nothing relaunches what is being killed. END NOW stops a job; an update or shutdown parks it for the user's Resume. WIND DOWN lets running seats finish, `runJobSeat()` refuses every new one (`held: true`; only the seats of a council that already runs are exempt), and the job parks. A refused launch is not an attempt and costs no launch budget.
- Safe-Wrapper: `pickLead()` in `server/router.mjs` + `stopAll()` in `server/studio_services.mjs`

### HST-09: Parallel tasks never lose or overwrite work
- Applies-To: server/studio.mjs, server/git_worktrees.mjs
- Guard: studio:parallel-tasks-stay-safe
- Rule: Only an Isolated job in Full Tilt overlaps its writers (`parallelJob()`), each in its own worktree and never more than `maxWorkers()` per department; Normal and Checkpointed jobs run one task at a time. `taskWaits()` decides the order: a task listed in `needs` must be done, tasks with overlapping `files` keep the Lead's order, and an unknown name or a plan without `needs` falls back to list order. Tasks and departments are both ordered by `waitGraph()`: a need always wins over list order and overlapping folders, only a need that would close a circle is left out (and reported), and no fallback ever starts something before what it needs. A failed department skips everything behind it before anything else starts. A Checkpointed task keeps the ONE snapshot from before its first bee; when a bee ends without success, `checkLeftovers()` puts foreign edits back and names the rest to the next bee. Every change of the job's branch (`integrate()`, `commitSnapshot()`, removing a merged worktree) runs inside `lockFor("merge:" + jobId)`; shared-file grants keep `lockFor("shared:" + projectId)`. A merge conflict is redone on top of the merged work at most `STUDIO_CONFLICT_RETRIES` times without using an attempt, then it counts as one; unmerged edits always stay on their own branch. `runTasks()` returns only when none of its tasks runs, and a stop or pause cancels the bees that still wait for a slot (`drainQueued()`; every pause goes through `parkJob()`).
- Safe-Wrapper: `runTasks()` + `taskWaits()` + `waitGraph()` in `server/studio.mjs`

### HST-10: A seat without quota is skipped, and launches stay bounded
- Applies-To: server/studio.mjs, server/orchestrator.mjs, server/router.mjs, server/cycle_engine.mjs, web/studio_setup.js
- Guard: studio:quota-failover-and-launch-limit
- Rule: When a Studio worker or Lead fails with `classifyWorkerFailure() === "quota"` (including `RESOURCE_EXHAUSTED`), `noteQuotaExhausted()` rests its whole quota pool until the reset time in the error (else a default), every later Studio pick excludes it, also one that already waits for a slot, and the same work moves to the next seat outside SAVE without using an attempt. `runProvider()` notes the empty seat (`noteQuota`) before it wakes waiting bees or frees the slot. Only what the CLI reports counts (`failureText()`: error, stderr, last error event, and the answer text only when there is no other error), never a bee's prose about rate limits. A seat whose rest is over may be used again. The refused launch is refunded at most `STUDIO_MAX_QUOTA_REFUNDS` times per job, kept across Resume; after that it counts. The job parks only when no seat is left. A picture task without any generator parks nothing: it ends as `blocked_asset`, with the known reset time, and only it and the tasks that need it wait; Resume starts just those again. A Studio job may launch 16 seats per dispatched department, at least 24 and never more than `STUDIO_MAX_LAUNCHES_CEILING` (240); the limit is only ever raised, and only `createStudioBudget()` can pass 24, so Honey Climb and Ever-Buzz keep `CYCLE_CEILINGS`. Its time limit scales the same way: `studioMinuteLimit()` gives 30 minutes per dispatched department, at least 120 and never more than `STUDIO_MAX_MINUTES_CEILING` (720), only ever raised (`raiseMinutes()`, Studio jobs only), also on Resume.
- Safe-Wrapper: `noteQuotaExhausted()` + `quotaExcluded()` in `server/orchestrator.mjs` + `createStudioBudget()` in `server/cycle_engine.mjs`

### HST-11: A specialty is a preference, never a way around the quota rules
- Applies-To: server/specialties.mjs, server/router.mjs, server/orchestrator.mjs, server/studio.mjs, web/studio_setup.js, web/settings_modal.js
- Guard: studio:specialty-is-a-preference
- Rule: `SPECIALTIES` in `server/specialties.mjs` is the only table of preferred seats; a department without a stored `specialty` gets one from its name (`effectiveSpecialty()`), which is computed and never written back. `pickLead()` chooses the match only from its already filtered `usable` seats and `pickForTask()` only through `pickSpecialtySeat()` -> `pickFrom()`, so SAVE, caps, the Lead cap, resting pools, sign-in and concurrency apply unchanged and the user's drag order follows when no preferred seat is free. Order of decision: a pinned Lead or a manual pick, the Scout slot for scout items (WRK-13), a seat the Queen or a Lead named, the specialty, the drag order; every seat passed over is named in the reason. `settings.specialtyRouting: false` removes the step for Leads and bees alike; both read the switch only through `withRoutingPrefs()`. The `fable` entry of a specialty counts for the Lead only; a bee reaches Fable by name alone (WRK-13), and `beeReadOnly()` lets its task decide whether it may write.
- Safe-Wrapper: `pickSpecialtySeat()` + `withRoutingPrefs()` in `server/router.mjs` + `effectiveSpecialty()` in `server/specialties.mjs`

### HST-12: Only a failed image run says that Nano Banana is cooling down
- Applies-To: server/tool_cooldowns.mjs, server/orchestrator.mjs, server/project_wizard.mjs, server/index.mjs, server/capabilities.mjs, server/router.mjs, web/tool_cooldowns.js
- Guard: local_image:nano-banana-evidence
- Rule: Gemini's image tool has a limit of its own, separate from its text quota. `noteImageRun()` starts a cooldown only when an image task ran on the Gemini seat, made no picture and failed with a quota error (error, stderr, an error step, or its answer without code). An answer in plain words needs a clear limit phrase and a failure beside it; questions, denials, conditions and words about the finished picture say nothing. Other work never counts, whatever it says about 429 or rate limits, and neither does a Gemini API key. A limit of the image tool itself (`isImageToolLimit()`: its own step failed, the line names pictures, or the text model still answered) does not rest Gemini's text quota or account (HST-10); a quota error that does not say so, and any other failure, is judged as usual too. Each run counts once. A picture that was made ends the cooldown, unless its run began before it. The time comes from the error (1 minute to 24 hours), else 5 hours marked as an estimate; a repeated error never moves a known time. While it cools down, automatic picks go to the generator on this PC, never silently to a paid API, and a choice the user makes still runs. In a Studio job without a ready local generator only that task waits (`blocked_asset`, HST-10). Saved are the reset time and counters (`toolCooldowns`); "busy" is always read live. The pills sit on the MODEL CONTROLS title bar, outside the Weekly / 5-hour bars, count down in the page (30 s) and are plain text.
- Safe-Wrapper: `createToolCooldowns()` + `imageQuotaEvidence()` in `server/tool_cooldowns.mjs`

### HST-13: Finished and paused cards wait while the chat works
- Applies-To: web/hill_card.js, web/pivot_card.js, web/app.js
- Guard: studio:rest-cards-hide-while-busy
- Rule: A card that says nothing runs (job finished, job paused, Ever-Buzz paused, Honey Climb paused, the closed "Restore files" row, the proof gate) is hidden while `threadIsBusy()` is true for its chat: a live turn, a thinking indicator, or a bee that is queued, starting or working. It comes back when the chat is idle. Cards that need a decision to go on and the file picker the user opened for this very job stay. `setThreadBusy()` is the only code that changes `S.busy`: busy counts at once, idle after a short settle time, so a card does not flash between two turns; Stop and a failed Regenerate are idle at once. Every `/api/state` corrects the turn and the thinking indicator of threads without a newer fact (`syncBusyFrom()`), so a lost event cannot hide a card for good. Live events, own clicks, snapshots and loaded queues are numbered by one counter, a request when it is sent, and an overtaken answer never changes a chat's state (`isNewestTurnFact()`).
- Safe-Wrapper: `setThreadBusy()` + `syncBusyFrom()` in `web/app.js`, `studioChatCards()` in `web/hill_card.js`

## Mechanism: Production Methods

A project may have a production contract: which method makes each hard part, what must be proven before work is scaled up,
and which real assets are owed. SQLite holds the approved revision; models propose, the server decides, the user approves.
A project without a contract is a legacy project and behaves exactly as before.

### MTH-01: Every rule and ban names its exceptions
- Applies-To: server/methods.mjs, server/db_store.mjs, server/design_rules.mjs
- Guard: methods:contract-and-exceptions
- Rule: `validateContract()` refuses a rule or ban without a non-empty `exceptions[]`, an exception without `id`, `predicateId`, `grantedBy`, `scope`, `expires`, `requiresInstead`, `ceiling` or `recordedAs`, a project-wide scope, an unknown predicate and a ceiling above the predicate's own. A detector entry names a curated detector with plain words and globs; a pattern or code in a contract is refused. The hash is SHA-256 over `canonicalJson()`. The files in `docs/production` are copies: `checkExportDrift()` only hashes them, an edited one makes the gate stale (`policy_export_drifted`) and is never read as policy. The `method_*` tables are additive (DAT rules; `schema_version` stays).
- Safe-Wrapper: `validateContract()` + `checkExportDrift()` in `server/methods.mjs`
- Exceptions: `user_edited_export` (an edit the user approves becomes a new revision); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-02: Only the server grants an exception
- Applies-To: server/methods.mjs, server/production_gate.mjs, server/method_checks.mjs, server/git_worktrees.mjs, server/index.mjs
- Guard: methods:server-only-grants
- Rule: Exceptions point at the fixed predicate list `PREDICATES`; `issueGrant()` accepts only one that the approved contract names, with real folders, one pillar or named assets, and `user_click` ones only with the user's own click. Every use asks `evaluateGrants()` again: a new revision, the end time, an expiry event or `revokeGrant()` ends a grant. Text such as `// METHOD_OK` in code or in an answer is never read as permission, and a bee's edit under `docs/production` is refused. Worktrees (v2.9.1): `create()` puts the approved files of `productionFiles()` into every new worktree as a commit of its own and remembers it in `refs/hivemind/seed/<id>`; `syncSeed()` renews them when a job is resumed, and `baseCommit` never moves. `diffBase()` hides these files from a diff only while they are unchanged. `merge()` refuses a changed copy (`production_docs_changed`) and otherwise merges a child commit without them, so the user's own copies are never written, moved or staged. Every `worktrees.merge()` passes `ownFiles`, as paths inside the project.
- Safe-Wrapper: `issueGrant()` + `evaluateGrants()` in `server/production_gate.mjs`
- Exceptions: `registered_vector_or_hud` (parts the approved contract draws in code on purpose); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-03: An undecided method never becomes a plan
- Applies-To: server/methods.mjs, server/production_gate.mjs, server/studio.mjs
- Guard: methods:rejected-methods-stay-out
- Rule: A contract with an undecided method stays `unresolved` and starts nothing but research. `pivot()` puts a failed method on the list of its pillar; that list outlives revisions and restarts, `saveDraft()` and `approve()` refuse a contract that brings it back, and `addLeadTasks()` hands out no brief that asks for it. After `MAX_PIVOTS` (2) changes the answer is `target_or_budget_review_required`.
- Safe-Wrapper: `refusedEntry()` in `server/studio.mjs` + `pivot()` in `server/production_gate.mjs`
- Exceptions: `hard_constraint_single_method` (a hard limit leaves one method); `local_or_supplied_evidence` (facts from local files or the user, provisional); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-04: Proof comes before scaling
- Applies-To: server/production_gate.mjs, server/studio.mjs, server/orchestrator.mjs, server/v2_routes.mjs
- Guard: methods:one-admission
- Rule: `admit()` is the one decision for every automated start: Studio start, Resume, Lead briefs and each task, Start Work, saved workflows, `/batch` and every bee in `runWorkers()`, Honey Climb and Ever-Buzz. While the gate is closed only research that cannot write, the proof job of one pillar and folders the user freed may run, and the last two only with a contract that is approved, decided and unchanged. Manual means a shortcut the user typed just now: an approved plan of the Queen and a scheduled task ask the gate. A freed folder counts only for a Studio task, which the server keeps inside its paths, never for the `owns` label of another bee. Labels open nothing: read-only is forced by the server, and a proof job has a server-owned budget of bee starts and new asset files (`PROOF_LIMITS`). An unreadable contract starts nothing. New automatic ways to start work must ask `admit()` too.
- Safe-Wrapper: `admit()` in `server/production_gate.mjs`
- Exceptions: `bounded_proof_work` (the small proof job); `user_continue_unproven` (the gate opens as accepted, never as proven); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-05: No silent placeholders
- Applies-To: server/method_checks.mjs, server/studio.mjs, server/methods_upgrade.mjs
- Guard: methods:detectors-and-obligations
- Rule: `runDetectors()` looks at the changed files before they are taken over. In an Isolated job a clear hit is refused; Checkpointed work is already in the folder, so it becomes a visible debt that keeps the gate closed; an unclear hit is a debt too and costs no proof attempt. An edited file of `docs/production` is settled once it has the server's own bytes again. The detectors are plain code with linear cost. Finding nothing never proves an asset: `auditObligations()` wants every owed file on disk, not flat, and used by the project. An upgrade (v2.9.1, `proposeArt()`) requires only pictures the game itself uses, and its proposal passes that same audit; scratch folders neither count as art nor as a user of it, and art nothing uses is listed with `required: false`. A broken approved contract is only repaired as a new revision after the user's click.
- Safe-Wrapper: `runDetectors()` + `auditObligations()` in `server/method_checks.mjs`
- Exceptions: `user_approved_greybox` (stand-ins in named folders until the proof); `registered_vector_or_hud` (vector or HUD parts the contract names); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-06: Proof is a real, current picture
- Applies-To: server/production_gate.mjs, server/proof_capture.mjs, server/godot_capture.mjs, server/studio_services.mjs, server/hill_verify.mjs, server/headless_rules.mjs
- Guard: methods:current-real-capture
- Rule: A proof picture is taken by the server with a real renderer (`validateCaptureCommand()`, WRK-23). It counts only for the same contract revision, capture recipe and integrated work it was taken from; a blank, cancelled, missing or older one leaves the part `UNVERIFIED`. Every judged picture is written to `method_evidence`. `verifyCaptureProvenance()` in `server/proof_capture.mjs` checks each picture before anybody judges it: written after the capture began, the expected size, not blank, real movement where the part moves, no copy of a concept picture, and the same work before and after. Godot runs with its real Vulkan renderer (`buildGodotCaptureCommand()`), at the size the project itself sets, because Movie Maker ignores another one. Before any launch, the import included (v2.9.1): `scanWindowCalls()` reads every `.gd` and `.cs` file, addons too, and code that sets the window's mode, position or screen without an early return for `HIVEMIND_CAPTURE` (or the `movie` feature) stops the capture with `fullscreen_risk` and its file and line; a scan that cannot finish stops it too. `pickProofScene()` never knowingly films a boot, title or menu scene (`proof_scene_needed`). The launch is `--windowed --single-window`, `HIVEMIND_CAPTURE=1` comes from the server only, a project command that starts Godot gets the same checks whatever was granted, and nothing is tried again on the visible desktop. The scan blocks the known ways to a fullscreen window; it is no wall against plugins or compiled code. A command that opens an off-screen window needs `capture_ladder_rung`, a visible one `approved_playtest`; a web part uses the built-in Browser at desktop width and never starts a browser of its own (BRW-03). A capture takes the one heavy-task slot (`heavySlot()`), so it never runs beside the local image generator (WRK-25). `probeToolchain()` only looks at files: it installs and starts nothing. The pictures live in `<dataDir>/proof-captures/` (disposable, DAT-03) and are sent out only while their hash still matches.
- Safe-Wrapper: `createProofService()` in `server/proof_capture.mjs` + `recordVerdict()` in `server/production_gate.mjs`
- Exceptions: `capture_ladder_rung` (the server's own offscreen capture); `approved_playtest` (a visible window the user approved); `no_visual_output` (a part without a picture is judged by its output); `user_supplied_capture` (the user's own picture, never proven); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-07: The server decides the verdict
- Applies-To: server/production_gate.mjs, server/visual_critic.mjs
- Guard: methods:verdict-order
- Rule: `computeVerdict()` has no scores and one order: UNVERIFIED, MISSING_ASSET, METHOD_FAILURE_PIVOT, IMPLEMENTATION_FIX, POLISH, PASS. A pivot needs two makers or the user (`confirmed`), or two focused fixes without a gain (`plateau`, worded as "two focused fixes did not improve this"). Only a focused fix judged on a valid picture counts as an attempt; a missing asset, an empty quota and a cancelled run never do. Attempts are kept per project, pillar, observable and revision, pivots per project and pillar, both in SQLite. A ceiling only lowers a verdict. The reviewer (`judgeObservables()`) answers in four words per point (meets, close, misses, cannot_tell) and never in numbers. When it blames the method, `confirmMethodLimit()` asks a reviewer from another maker, who is not told about the first answer; without a second maker the user decides.
- Safe-Wrapper: `computeVerdict()` in `server/production_gate.mjs`
- Exceptions: `single_maker_connected` (the same maker reviews, and it can never confirm a method failure); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)

### MTH-08: Merge, tick and gate are separate decisions
- Applies-To: server/studio.mjs, server/production_gate.mjs, server/orchestrator.mjs, server/v2_routes.mjs, web/pivot_card.js, web/hill_card.js
- Guard: methods:merge-is-not-proof
- Rule: The Wax Seal says that the work builds; `spent.proofSeal` beside it says whether the hard parts are proven. Checks the user approved with the contract run in the Wax Seal, and a required one that did not run makes it `unverified`. While the gate is closed `acceptJob()` merges only with `confirmQualityUnproven: true`, never opens the gate, and no plan item is ticked. The Queen's review gets both seals and the exceptions in force. A passed proof does not open the gate by itself: the user approves the picture they saw (`approveProof()` with its `captureHash`; a newer proof is refused). The `/production-gate` routes take only the exceptions in `USER_EXCEPTIONS`, unknown fields are refused, and a grant is ended only through its own project. The proof card (`web/pivot_card.js`) is plain DOM in the chat (GPU-00, GPU-01), stays hidden without an approved contract, shows a closed gate even before the first job, offers "Continue Without Proof" after a question (`accepted_unproven`, never PASS), calls a plateau only "Two focused fixes did not improve this", and says before a merge that scaling stays locked.
- Safe-Wrapper: `runProofSeal()` + `acceptJob()` in `server/studio.mjs`
- Exceptions: `user_continue_unproven` (the user goes on without proof); `user_override_unproven` (the user switches the rule off for one named part, and it counts as accepted, never as proven)


## Mechanism: Honey Climb

Honey Climb (try, measure, keep only strict gains) and Ever-Buzz (∞) (bounded work cycles) share one engine,
`server/cycle_engine.mjs`. A model never decides that it succeeded.

### HIL-01: A climb needs a locked spec and the user's own Arm click
- Applies-To: server/hill_climb.mjs, server/studio.mjs, server/v2_routes.mjs, web/hill_card.js
- Guard: hill_climb:spec-and-user-arm
- Rule: `validateClimbSpec()` demands a concrete goal, narrow `owns`, at least one guard command, a measurable target and limits within the ceilings, protects every file that decides the result, and returns a deep-frozen spec with its SHA-256. `arm()` needs `userConfirmed === true`, `source: "user"`, hands-off consent, the exact named files and the exact revision hash; any later change to spec or workspace burns the token. Only the HTTP route behind the Arm button calls it: a Lead, Turbo, Start Work, a timer or Ever-Buzz can propose a climb but never arm one.
- Safe-Wrapper: `createClimbArmory()` in `server/hill_climb.mjs`

### HIL-02: The server measures, and only a strict gain is kept
- Applies-To: server/hill_climb.mjs, server/hill_verify.mjs, server/image_metrics.mjs, web/hill_card.js, web/studio_hive_view.js
- Guard: hill_climb:server-measured-and-strict
- Rule: Results come from the server's own runs of the verifier (median, noise = 1.4826 × MAD, never a shell). `isStrictImprovement()` keeps an attempt only when it beats the best by MORE than `max(minDelta, 2 × noise)`; a tie, noise or an unreadable number restores the best checkpoint. A baseline noisier than the distance to its target is refused. No "% match" is ever computed or shown, and percentages in a critic's notes are stripped.
- Safe-Wrapper: `measureCandidate()` in `server/hill_verify.mjs`

### HIL-03: Honest pictures, and resets only inside Hivemind's own worktrees
- Applies-To: server/hill_climb.mjs, server/git_worktrees.mjs, server/checkpoints.mjs, server/studio.mjs, web/hill_card.js
- Guard: hill_climb:visual-honesty-and-reset
- Rule: `checkVisualHonestyDiff()` stops a climb that adds mesh files, bpy scripts or procedural meshes. The visual critic comes from another maker than the worker and is asked twice with A and B swapped; only two agreeing answers count. The first render waits for the user. `git reset --hard` and `git clean` exist only in `resetTo()`, after `ownWorktree()` proved an `hmd/*` branch, the exact real path `<dataDir>/worktrees/<project>/<worker>`, its own git root and the matching HEAD, so the user's checkout can never be reset. `resetToTree()` first commits an unfinished attempt aside and then goes through `resetTo()`. The first render is copied to `<dataDir>/honey-climb-captures/<runId>/` before the folder is put back and is served only by its run id behind the access token; without a visible picture "Looks right" stays disabled.
- Safe-Wrapper: `resetTo()` in `server/git_worktrees.mjs`

### PST-01: Ever-Buzz is bounded, and only the user starts or resumes a run
- Applies-To: server/cycle_engine.mjs, server/hill_climb.mjs, server/studio.mjs, server/v2_routes.mjs, server/runners.mjs, server/work_timers.mjs, web/hill_card.js
- Guard: hill_climb:ever-buzz-bounded
- Rule: Every run has a measurable stop condition plus limits for hours, cycles, cycle length, launches and no progress, none above the frozen `CYCLE_CEILINGS`. Quota spend only adds up: a window reset never refunds it, a resumed run keeps it, and a missing window or a reading older than 15 minutes refuses a launch (each window carries its own `fiveHAt` / `weeklyAt`; the time of the request is never used as the age of a reading). One exception (v2.10.0): a plan without a 5-hour window may run on its weekly limit alone, only while the provider itself said so (`fiveHAbsent === true` with a `fiveHAbsentAt` at most 15 minutes old) and the weekly reading is fresh. Its 5h stays `null` (never a made-up 0 %), the weekly cap of 10 % still holds, and a 5h value that is missing without that flag refuses. A lower reading inside the same known, still running window (reset times at most 2 minutes apart) corrects an old value: it adds 0 spend and refunds nothing. A drop with a moved, passed or unknown reset time is charged as a new window. A job rests only after all its CLIs have exited (0 tokens). A restart, update, shutdown or WIND DOWN parks it. `POST /api/v2/ever-buzz/:runId/resume` is the only way on (`userInitiated === true`): it reads the quota fresh, keeps the original deadline and launch count, and checks the stop condition before the first new cycle. A paused Honey Climb goes on only through the user's `decision` route: `resumeClimb()` refuses while another job runs (it stays paused), sends a changed spec back to the Arm card, restores the best checkpoint, and keeps the attempts, launches, quota spend and running time already used. Stop always targets the run it names, never the Studio job beside it. Protocol changes, work timers and the scheduler have no path into it. Codex's own unattended goal loop is never used.
- Safe-Wrapper: `createEverBuzzService().resume()` in `server/studio.mjs`

## Mechanism: Telemetry

The usage bars, the router and the autonomous quota gate all read one snapshot, `buildTelemetry()`. A wrong or old number
there sends work to an empty subscription or blocks a full one.

### TEL-01: A live usage read decides, window by window
- Applies-To: server/telemetry.mjs, server/codex_oauth_usage.mjs, server/claude_oauth_usage.mjs, server/plan_detect.mjs, web/usage_chart.js
- Guard: telemetry:live-quota-authority
- Rule: `classifyCodexWindows()` is the only reader of a Codex rate limit (live answer, session rollouts, override file). It names a window by its length (4-6 h = 5h, 6-8 days = weekly, any other length is ignored) and uses the position only when neither slot carries a length. A window counts as absent only when its slot is an explicit `null` beside a recognized one; a missing key means unknown. Every window carries its own `…At`, `…Source`, `…LiveAt` and `…AbsentAt` through the readers, the cache file and the snapshot, and `pickWindowValue()` is the only code that chooses between two views of a window (files, live reads, cache, shared Claude 5h). The newer live read wins, up or down, even with an earlier reset (plan upgrade). `…LiveAt` stays as a floor: a local or cached value measured at or before it never comes back, except a higher Claude CLI event less than 60 s older than the live read. Only `claude-oauth`, `codex-oauth` and `agy` count as live; a browser value, a rollout and an old cache entry never do. A live read is dated with the start of its request. The sign-in modules only read: they never write, rename or refresh a credential file, and no token, path or raw error reaches a snapshot (only the codes `ok`, `expired`, `unauthorized`, `rate_limited`, `error`, `missing`). One Refresh click reads the usage once; the provider list then only rescans the CLIs.
- Safe-Wrapper: `pickWindowValue()` in `server/telemetry.mjs` + `classifyCodexWindows()` in `server/codex_oauth_usage.mjs`

## Mechanism: App Actions

Queen Bee knows this app's own settings and can suggest a change. A suggestion is a card; the change is the user's click.
Text from a model, a file, a web page or a bee must never be able to change the app.

### ACT-01: One registry and one apply path for every setting
- Applies-To: server/app_actions.mjs, server/index.mjs, server/state_store.mjs, web/settings_modal.js
- Guard: app_actions:one-registry-one-path
- Rule: Every key of `freshSettings()` (nested objects key by key) has an entry in `APP_ACTION_REGISTRY` or a written reason in `chatExempt`; a new setting without one fails the build. An entry is typed (`tier` read / confirm / panel, `scope`, `expose`, `read`, `validate`, `apply`, `undo`) and there is no generic patch action. Keys, sign-ins, CLI paths, endpoints, restores, deletes, installs, updates, hardware acceleration (SET-01, SET-02), the voice folder (SET-06), contract and proof approval (MTH-02), Arm (HIL-01) and Ever-Buzz (PST-01) are `panel`: a card may only open their real control. Routes and cards change a setting through the same `sharedApply` functions, so every follow-up (limits, waiting bees, CLI scan, broadcasts) happens on both. `setPriority()` refuses an unknown seat before it changes anything.
- Safe-Wrapper: `sharedApply` in `server/index.mjs` + `uncoveredSettings()` in `server/app_actions.mjs`

### ACT-02: Model text is never consent
- Applies-To: server/orchestrator.mjs, server/app_actions.mjs, server/wave_planner.mjs, server/handoff_notes.mjs, server/peer_collab.mjs, server/studio.mjs
- Guard: app_actions:model-text-is-not-consent
- Rule: `APP_LOOKUP` and `APP_ACTIONS` are in every list of control markers, so bee output, notes and synced text are defused. Inside a code block, a quote or an indented block they are plain text: they neither start nor end a section. They count only in the Queen's own reply to words the user typed (`options.chatText`) in a visible chat; schedules, plan runs, workflows, voice relays, resumed work, reviews and Direct models never lead to a card. `offer()` only reads: it checks at most the first proposals, posts at most 3 cards and names how many remain. Everything else the model wrote in a proposal is dropped.
- Safe-Wrapper: `appTurn()` + `hideQuotedAppMarks()` in `server/orchestrator.mjs`

### ACT-03: A click is bound to one card, works once, and carries no value
- Applies-To: server/app_actions.mjs, server/index.mjs, server/production_gate.mjs, server/methods_upgrade.mjs, server/state_store.mjs, web/app_action_card.js
- Guard: app_actions:bound-single-use-click
- Rule: `POST /api/app-actions/respond` takes `{ threadId, messageId, actionId, decision }` and nothing else, and only with the desktop's own token in the header; it is not reachable through `/remote/*`, `offerPermissions()` or a bee's token (RMT-01). What a card may do lives in memory only (frozen arguments, hash of the value shown, 30 minutes); the chat keeps display text, so a restart, a restored backup or a forked chat ends it. `respond()` claims the card before anything can wait, then compares the value again: a changed one answers 409 with a fresh card, a second click gets the first result. A waiting card is replaced only by a card about the same thing. `amendProofBudget()` needs `userInitiated: true`, the approved revision, an unchanged export and whole numbers between what is used and `PROOF_LIMITS`; it writes one note in the gate's details and leaves the contract, its files, the state, the verdict, the exceptions and the counts alone. Gate rows are written only by the audited `setGate()` callers.
- Safe-Wrapper: `createAppActions().respond()` in `server/app_actions.mjs` + `amendProofBudget()` in `server/production_gate.mjs`

### ACT-04: What the Queen is told is small, live and free of secrets
- Applies-To: server/app_actions.mjs, server/orchestrator.mjs, server/context_meter.mjs
- Guard: app_actions:bounded-honest-context
- Rule: The index takes at most 600 bytes and goes out once per session (`queenCtxHash.app`); an unrelated turn of a warm chat gets 0 bytes. Live values are added to the end of the prompt only for settings the user named, at most 2,400 bytes, one flat line each with section names defused, and the context meter reserves both amounts (CTX-03). A key is only ever `set` or `not set`; sign-ins, paths and addresses never appear. There is at most one `APP_LOOKUP` follow-up per turn, and it only reads.
- Safe-Wrapper: `appActionLine()` + `liveBlock()` in `server/app_actions.mjs`

### ACT-05: A card says what really happened
- Applies-To: server/app_actions.mjs, web/app_action_card.js
- Guard: app_actions:honest-result
- Rule: Every word on a card is written by the server and escaped. "Applied" needs a read-back of the live value; an error with the old value in place says "Nothing changed"; anything else is "unclear" with a "Check result" button and no automatic retry. Undo exists only where an entry allows it (never for END NOW) and only while the live value is still the applied one.
- Safe-Wrapper: `runApply()` + `runUndo()` in `server/app_actions.mjs`

## Mechanism: Media Studio

Storyboards, prompts, a reel and three ways to make a picture or clip: by hand on a website, on this PC, or with one paid
click. Money, the graphics card and the user's sign-in are the three things this panel must never get wrong.

### MED-01: A paid run needs one click bound to one exact request
- Applies-To: server/media_spend.mjs, server/media_studio.mjs, server/provider_higgsfield.mjs, server/mcp_http_client.mjs, web/media_studio.js
- Guard: media:paid-needs-bound-click
- Rule: The only paid call is `higgs.submit()` inside `submit()`, and it stands behind `gate.consume()`. An approval is random, kept in memory, valid for 2 minutes and used up before anything is sent, whatever happens next. It belongs to the session of this app start and to one sign-in, and it is bound to account, project, shot revision, provider, tool, model, settings, prompt, reference hashes, a quantity of one and the price shown; an edit, a restart, another account or another price voids it. The run is saved before the request leaves, with no wait in between, and in the same step in which it leaves the sign-in and a stop are checked once more. A run counts as "not started" only when the request never left; every other failure, a refusal included, becomes `unknown`: it is never sent again, never batched, and nothing falls back from a free way to a paid one. While an unclear run is open, no second one starts in any project; the error names the project, and the user can check or close it. A tool that cannot promise exactly one result is not offered, and the price question carries no id of this PC. The text says "Uses credits via MCP", never "free" or "unlimited".
- Safe-Wrapper: `createSpendGate()` in `server/media_spend.mjs` + `callOnce()` in `server/mcp_http_client.mjs`

### MED-02: One lease owns the GPU
- Applies-To: server/gpu_lease.mjs, server/index.mjs, server/media_studio.mjs, server/comfy_bridge.mjs
- Guard: media:one-gpu-lease
- Rule: A Media Studio GPU job runs only while it holds the one lease: look and reserve in one step, check the hardware, look again, then hold. The lease id is in `orchestrator.heavyWorkers`, so heavy bees and proof pictures see it; the local picture generator (`pictureCheck()`) and GPU or local-model bees (`leaseGuard()`, before and after the hardware check) ask it directly, also when "one heavy task" is off. A job is on the books before its first wait, so END NOW reaches the preparation too. `jobRegistry.stopAll()` and `activeCount()` include media jobs, so END NOW, Wind Down, updates and shutdown reach them. Work that runs on the processor (FFmpeg) takes no lease.
- Safe-Wrapper: `createGpuLease()` + `pictureCheck()` + `leaseGuard()` in `server/gpu_lease.mjs`

### MED-03: Sign-in by public client document and fixed loopback callbacks
- Applies-To: server/mcp_oauth.mjs, server/mcp_http_client.mjs, server/provider_higgsfield.mjs, docs/oauth/higgsfield-client-metadata.json, .github/workflows/pages.yml, scripts/publish_release.mjs
- Guard: media:oauth-cimd-loopback
- Rule: The client id is the address of `docs/oauth/higgsfield-client-metadata.json`, built from `DEFAULT_REPO`; that file, `CALLBACK_PORTS` and the published page always agree, and renaming the repo or account breaks every sign-in. There is no client registration code. The callback listens on `127.0.0.1` on one of the five listed ports, answers `GET /callback` only, for 5 minutes, with PKCE S256 and a single-use 256-bit state compared in constant time before the code is used. Every address from discovery must be https on an allowed host, redirects are never followed, and the workflow copies exactly that one file. A saved address is checked again before a token goes there, a late answer of an older attempt changes nothing, and a sign-out Higgsfield did not confirm says so. `HIGGSFIELD_CONNECT_ENABLED` (or `HIVEMIND_HIGGSFIELD_CONNECT`) switches the card, the `higgsfield/*` routes and the release check off together.
- Safe-Wrapper: `createMcpOAuth()` in `server/mcp_oauth.mjs` + `clientMetadataPreflight()` in `scripts/publish_release.mjs`

### MED-04: Sign-in tokens stay sealed
- Applies-To: server/keystore.mjs, server/mcp_oauth.mjs, server/runners.mjs, server/index.mjs
- Guard: media:tokens-sealed
- Rule: Tokens are saved only as the named entry `higgsfieldOAuth` (at most 16 KiB) of the encrypted key store. A new or refreshed token is saved first, then given to the output scrubber through `refreshSecrets()`, and only then used; `scrubSecrets()` and `secretValues()` both know it. Two callers share one refresh, so a rotated token is never used twice. A token never appears in a log, another file, an answer to the window or a bee's text.
- Safe-Wrapper: `setBlob()` in `server/keystore.mjs` + `signInSecretsOf()` in `server/mcp_oauth.mjs`

### MED-05: Bees get no paid tool server
- Applies-To: server/paid_mcp.mjs, server/runners.mjs, server/extensions.mjs, server/media_routes.mjs
- Guard: media:bees-cannot-spend
- Rule: `PAID_MCP_HOSTS` is the one list, matched by the host of a server's address in every spelling the CLIs use; a `paid: true` mark or the word "higgsfield" in the name or command counts too. Every Claude run refuses `mcp__higgsfield` and each configured server on that list, wherever it was registered; the bridge never copies one to another CLI. Media routes refuse bee tokens, need the window's own token in the header for any change, and are not part of `/remote/*` or the Queen's tools; the `higgsfield/*` ones answer 403 unless the desktop sign-on is known to be on. Other CLIs are only searched: a server that Hivemind cannot block there is named under Connections, together with the plain limit that a bee with a command line can start a signed-in program by itself.
- Safe-Wrapper: `paidDenyList()` in `server/extensions.mjs` + `isPaidMcpDef()` in `server/paid_mcp.mjs`

### MED-06: Files by id, references in the backup, renders counted
- Applies-To: server/media_store.mjs, server/media_routes.mjs, server/backup_sync.mjs, server/db_store.mjs
- Guard: media:assets-by-id-and-counted
- Rule: Files live in `media-library/<project>/refs` and `/renders`, never in `attachments/`. A path enters only through the file picker route and is checked for network folders, its real location, its type by content and its size; everything else names a file by asset id. Before every read, write, copy and delete, in a backup and in a restore, a folder that is a link to another place is refused. A file that a shot or the Bible uses in any way cannot be deleted. A backup carries `refs/` up to its cap through collect, encode, decode, restore and staging, each with path checks. `BACKUP_MEDIA_RENDERS` leaves renders and staging out, and the backup says how many files and bytes that is and where they are. A reference that is left out, damaged or refused is named with its reason, in the backup and in the restore.
- Safe-Wrapper: `importPickedFile()` in `server/media_store.mjs` + `collectMediaFiles()` in `server/backup_sync.mjs`

### MED-07: Local engines are this PC only, bounded and stoppable
- Applies-To: server/comfy_bridge.mjs, server/media_ffmpeg.mjs, server/media_studio.mjs
- Guard: media:local-engines-bounded
- Rule: ComfyUI is reached on a loopback address only, on a click, and never started, installed or probed at startup; file names it sends are checked and sizes are counted while the file arrives. A workflow is checked against the installed nodes, custom nodes need a second yes because they run code, and video workflows are called experimental. Hivemind waits for an empty queue and interrupts only its own job id. FFmpeg gets arguments without a shell, encodes on the processor, is watched for 60 s without progress, has a largest output size, is stopped with its whole process tree and writes to a temporary file first, which is removed when it cannot join the library. A location for FFmpeg is a full local path or it is not saved. "Resize" is never called upscaling, and a draft voice never uses the paid voice engine; a voice of this PC is chosen first, and the online one says where the text goes.
- Safe-Wrapper: `createComfyBridge()` in `server/comfy_bridge.mjs` + `createMediaFfmpeg()` in `server/media_ffmpeg.mjs`

### MED-08: Loaded on first open, drawn in the page, hands off by hand
- Applies-To: web/media_studio.js, web/app.js, web/styles.css, web/flex_tree.js, server/media_studio.mjs
- Guard: media:lazy-inflow-handoff
- Rule: `web/media_studio.js` is imported when the panel is first shown, with one shared import and a retry after a failure; its reference stands before `createDock()` because a saved layout can show it during the first drawing. An answer for another project, or one that is older than the last save, is dropped, a live update waits while the user types, draws, clicks or watches, and hiding the panel stops its players. Every action keeps its own busy mark and gives its button back however it ends, waits for the last edit before it sends a shot on, and stays with the shot, chat and project it was started in. The prompt and every way to send it are visible at 1440 x 900 without scrolling. A tool whose check failed has no button. `.med` CSS rules are single lines without sideways scrolling, hover blur or layer hints. A browser handoff copies the prompt, puts that shot's frames in a folder and opens the page: no script, no typing and no captcha handling on that page.
- Safe-Wrapper: `loadMediaStudio()` in `web/app.js` + `createMediaStudio()` in `web/media_studio.js`

## Mechanism: Data & Isolation

User transcripts, backups, project-scoped drafts, thread sends, and private Browser sessions are protected by explicit
wrappers so async waits, exits, retries, or fallback paths never lose or leak data.

### DAT-01: Compaction never deletes stored messages
- Applies-To: server/state_store.mjs, server/db_store.mjs, server/index.mjs
- Guard: data_safety:non-destructive-compaction
- Rule: Before `setMessages()` replaces a thread's message list with a compacted summary, it appends the FULL pre-compaction transcript as a new snapshot: in SQLite mode to the append-only `compacted_archives` table (`appendCompactedArchive()`, `id INTEGER PRIMARY KEY AUTOINCREMENT`, written outside `writeFullState()`; the thread keeps only `compactedArchiveMeta` `{ count, latestAt }`), in JSON mode to `t.compactedArchive`. Snapshots are never capped, trimmed or deleted: no `.slice(-N)` / `.splice` / `.shift()` on an archive and no `DELETE FROM` / `UPDATE` on `compacted_archives`, so compaction #N keeps the original transcript. Legacy `thread.compactedArchive` arrays migrate once, idempotently, on open (`migrateCompactedArchives()`, schema_version unchanged). `GET /api/threads/:id/compacted-archive` returns EVERY snapshot (`getCompactedArchive()` -> `readCompactedArchives()`).
- Safe-Wrapper: `appendCompactedArchive()` + `readCompactedArchives()` in `server/db_store.mjs`

### DAT-02: Every exit path requests a bounded state flush before force-kill
- Applies-To: src-tauri/src/lib.rs, server/index.mjs
- Guard: data_safety:bounded-shutdown-flush
- Rule: `kill_backend()` invokes `flush_backend_before_kill()` (bounded timeout `POST /api/shutdown` with the launch token) before forcing process-tree termination, and `server/index.mjs` flushes pending state on `POST /api/shutdown`.
- Safe-Wrapper: `flush_backend_before_kill()` in `src-tauri/src/lib.rs`

### DAT-03: Every persistent store is registered in the backup manifest, and backups are complete and verifiable
- Applies-To: server/backup_sync.mjs, server/index.mjs, web/backup_sync_panel.js
- Guard: data_safety:backup-stores-manifest
- Rule: `server/backup_sync.mjs` exports `BACKUP_STORES` (`browser_data.json`, `scheduled_tasks.json`, `workflows.json`, `workflow_runs.json`, `rules.md`, `mcp_servers.json`, `adblock.json`, `cli_watcher_state.json`, `plugins.json`) and bundles/restores them alongside the database, vault, managed attachments and every `plugins-v2/` file (`BACKUP_PLUGIN_DIR`, relative paths validated by `safePluginRelPath()`), staying compatible with v1 / v2 legacy single-JSON backups. Machine-local secrets and config (`BACKUP_MACHINE_LOCAL`: `remote_devices.json`, vault / secrets keys, `machine_local.json`) and disposable per-machine data (`BACKUP_DISPOSABLE`: `hygiene-trash/`, `storage_hygiene.json`, and since v2.5.0 the model catalog cache `models_catalog_cache.json`, MOD-02, and the CLI plugin cache `cli_plugins_cache.json`, PLG-02; since v2.6.0 also `BACKUP_DISPOSABLE_STUDIO`: `studio-snapshots/` and `honey-climb-captures/`, and since v2.9.0 `proof-captures/`, file copies that only mean something on this PC, while the Studio database rows do travel) are never exported nor restored (`NEVER_EXPORTED`). `createEncryptedBackup()` holds the shared `hygieneLock` and first calls `reconcileQuarantineForBackup()`, which moves every still-referenced quarantined attachment back into `attachments/` (every one when the reference scan fails), so a portable backup is never missing a live image. Managed attachments get a generous ceiling (`BACKUP_ATT_MAX_BYTES` >= 512 MiB, an optional smaller `maxAttachmentBytes`); only when it is genuinely hit are the newest files kept first, and every file left out is returned in `skippedAttachments` (with `includedAttachments`) by `createEncryptedBackup()` / `POST /api/backup/export` and shown as a warning by `exportResultHtml()` in `web/backup_sync_panel.js` — never a silent success. The v3 bundle (raw blobs + SHA-256 per file + JSON index) is streamed through `zlib.createGzip()` and the cipher into the file (never `gzipSync`), so a 100+ MB export never blocks the event loop, and restore verifies every blob's SHA-256 before writing it. v2.4.5: `listSyncSnapshots()` is the ONLY caller of `inspectEncryptedBackup(filePath, { useCache: true })`, which reuses an in-memory, bounded digest cache keyed by the resolved path and a nanosecond BigInt fingerprint (`fs.statSync(p, { bigint: true })`: dev, ino, size, mtimeNs, ctimeNs), storing only VERIFIED valid results whose fingerprint is identical before and after the read, revalidating every entry after `DIGEST_CACHE_TTL_MS`, refreshing LRU order on hits and admitting a new entry into a full cache only by evicting an expired one (no thrashing above `DIGEST_CACHE_MAX`), so sync status polls never re-read / re-hash unchanged snapshots. Before reading or caching a candidate, `snapshotEscapes()` rejects symlinks / reparse points (`lstat`) and any file whose canonical `realpath` is outside the canonical sync folder; explicit inspect (`useCache` defaults `false`) and `decryptBackupFile()` (restore) always read and SHA-256 the whole file themselves.
- Safe-Wrapper: `createEncryptedBackup()` + `exportResultHtml()` in `web/backup_sync_panel.js`

### DAT-04: No personal literals in shipped defaults
- Applies-To: server/**, web/**, src-tauri/src/**, scripts/**
- Guard: data_safety:no-personal-literals
- Rule: Shipped code and defaults use neutral values (Stop Work defaults to `17:00`; a stored untouched legacy personal default migrates once on load); `server/`, `web/`, `src-tauri/src/` and `scripts/` never contain the retired personal time default, a hardcoded `C:\Users\<name>`-style user-profile folder outside the generic placeholder allowlist (`user`, `yourname`, `alice`, `bob`, `test`, `example`, `dev`, `admin`, `name`, `me`, `default`, `public`), or the current OS account's user folder; use `os.homedir()` / `%USERPROFILE%` instead. v2.5.0: `models_catalog_cache.json` (`saveOverlayCache()`) and `cli_plugins_cache.json` (`sanitizeCacheForDisk()`) never store a resolved CLI `exePath`, path, env, home folder, token or credential.

### DAT-05: Rules budget keeps project rules first and never truncates silently
- Applies-To: server/extensions.mjs, server/orchestrator.mjs, server/index.mjs, web/settings_modal.js
- Guard: data_safety:rules-priority-cap
- Rule: `RULES_TEXT_CAP` is >= 32,000 chars and worker bees get `WORKER_RULES_CHARS` >= 12,000. `loadRulesText()` allocates space by `RULE_SCOPE_PRIORITY` (project `AGENTS.md` / `CLAUDE.md` first, then the Hivemind `rules.md`, then inherited global CLI rule files) while the text keeps discovery order; whatever does not fit is cut from the lowest-priority files and replaced by an explicit `rulesTruncatedMarker()` line (`…[rules truncated: N chars omitted from <file>]`), and the cut files are returned in `omitted`. Workers re-fit the same sections by priority through `workerRulesText()` (never a head slice of the joined text). `GET /api/rules/global` returns `omitted` and Settings shows the `rulesTruncatedBadgeHtml()` badge (`data-rules-truncated`) whenever anything was cut.
- Safe-Wrapper: `fitRulesSections()` in `server/extensions.mjs` + `workerRulesText()` in `server/orchestrator.mjs`

### DAT-06: Routine saves write changed rows incrementally
- Applies-To: server/state_store.mjs, server/db_store.mjs, server/index.mjs
- Guard: data_safety:incremental-sqlite-writes
- Rule: In SQLite mode a routine save never deep-clones the whole state or calls `writeFullState()`: `addMessage()` writes ONE message row + ONE thread header row (`this.saveRows({ messages: [[threadId, msg.id]], threads: [threadId] })`), `upsertWorker()` writes only that worker's row (immediately on a status transition via `saveRows()`, debounced via `scheduleRows()` for streaming ticks, plus `pruneWorkerRows()` when the history cap drops records), `updateMessageMeta()` / `updateThread()` / `setThreadSuggestion()` write just their row, and single-key setters (`setPlanRun()`, `setQuotaPaused()`, work timers / context / safety settings) write one `kv` row via `upsertKvKey()`. `StateStore` tracks `dirtyMessages` / `dirtyThreads` / `dirtyWorkers` / `dirtyKv` / `dirtyFull`; `persistDirty()` writes all pending rows in ONE small transaction through `writeRowsIncremental()` (`appendMessageRow()`, `updateThreadMetaRow()`, `upsertWorkerRow()`, `pruneWorkerRows()`, `upsertKvKey()` in `server/db_store.mjs`, identical payload shape to `writeFullState()`), falls back to one whole-state `save()` when a full write is already due or a row is missing, and keeps failed rows pending. `writeFullState()` stays ONLY for bulk changes through `save()` (compaction, thread / project deletion, restore, migration). `flush()` (DAT-02 `POST /api/shutdown`, `close()`, tests) writes a due full save or every pending row synchronously, so nothing is lost on quit.
- Safe-Wrapper: `saveRows()` / `scheduleRows()` / `persistDirty()` in `server/state_store.mjs` + `writeRowsIncremental()` in `server/db_store.mjs`

### DAT-07: Browser data writes are compact, debounced and flushed on exit
- Applies-To: server/browser_store.mjs, server/index.mjs, web/browser_data.js, web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: data_safety:browser-store-debounced
- Rule: `browser_data.json` is written as compact `JSON.stringify(data)` (never pretty-printed). Explicit user actions (bookmarks, history / download deletes, imports, settings, Google profile changes) save at once; history visits go through the `.unref()`'d `scheduleSave()` debounce (`BROWSER_SAVE_DEBOUNCE_MS`), and `flush()` writes anything pending on `POST /api/shutdown`, server `close()` and before a backup export. Downloads reach disk only when new or on a state change in `DOWNLOAD_PERSIST_STATES` (never on a `progress` tick); `web/browser_data.js` posts only `shouldPersistDownload()` states and coalesces a page load's title + loaded visits through `createVisitCoalescer()`, and `wire_download_operation()` throttles live progress events with `download_progress_due()` (`DOWNLOAD_PROGRESS_MIN_INTERVAL_MS` = 250) while state changes always go out at once.
- Safe-Wrapper: `scheduleSave()` + `flush()` in `createBrowserStore()` + `download_progress_due()` in `src-tauri/src/native_browser.rs`

### DAT-08: State refreshes are slim and sequence-guarded
- Applies-To: server/state_store.mjs, server/index.mjs, web/app.js, web/state_refresh.js
- Guard: data_safety:compact-state-sequence-guard
- Rule: `web/app.js` `refreshState()` numbers every request with `stateRefreshSeq.next()` before its `await` and drops any response whose number is not newer than the last applied one (`stateRefreshSeq.accept(reqSeq)`), so an older, slower `/api/state` never overwrites a newer snapshot. It requests `compactStateUrl(openThreadIds())` (`?compact=1&threadId=<open thread ids>`): `store.compactSnapshot()` ships full `messages[]` only for the open threads (main chat, chat panes, side preview), a `compactMessageTail()` (newest messages + every permission / choice card among the newest 40) plus `messageCount` for every other thread, and only the first output line of older finished bees (`compactWorkersForState()`, `outputOmitted`); the bee inspector loads the full record on demand from `GET /api/workers/:id` (`loadWorker`). A thread whose list is not complete (`threadMessagesLoaded()`) is never rendered or indexed partially: `renderChat()`, chat panes and the side preview show a loading row and fetch it through `ensureThreadMessages()` (`GET /api/threads/:id/messages`). Bare `GET /api/state` stays the full, backwards-compatible payload.
- Safe-Wrapper: `createRefreshSequencer()` + `compactStateUrl()` in `web/state_refresh.js` + `compactSnapshot()` in `server/state_store.mjs`

### DAT-09: Backup hygiene is bounded, deny-listed first and validated
- Applies-To: server/storage_hygiene.mjs, server/backup_sync.mjs, server/state_store.mjs, server/db_store.mjs, server/index.mjs, web/storage_panel.js, web/settings_modal.js
- Guard: data_safety:bounded-backup-hygiene
- Rule: `server/storage_hygiene.mjs` is ONE single-flight async coordinator on the main thread (`fs.promises`, `setImmediate` every 25 files, the live SQLite connection, no extra Worker) that shares ONE `hygieneLock` with `server/backup_sync.mjs` (export, restore and staged restore), so cleanup never overlaps them, and never runs on shutdown (`hygiene.stop()` in `close()` and `POST /api/shutdown`, DAT-02). The weekly pass is one `.unref()`'d timer (first check after startup settles, then weekly, persisted `lastAutoRunAt`), skipped while bees, chat import, an export / restore or an update run. Backup pruning runs the hard deny-list FIRST (`BACKUP_DENY_EXACT` / `BACKUP_DENY_PATTERNS`: `hivemind.db` + `-wal` / `-shm`, `hivemind.db.last-good.bak`, `state.json`, `*pre-v2-backup*`, `*.corrupt*`, `*.repair*`, `v2_migrated.marker`, staged restores, `*.hmdbackup`), then only the anchored grammars in `<dataDir>` itself (non-recursive, regular files, no symlinks / reparse points, realpath inside `<dataDir>`): DB pool `/^hivemind\.db\.[\w.-]+\.bak$/`, `/^hivemind\.db\.bak-[\w.-]+$/`; State pool `/^state\.backup\.[\w.-]+\.json$/`, `/^state\.json\.bak[\w.-]*$/`; anything else is report-only. Each pool independently keeps everything younger than 14 days PLUS at least the 3 newest VALIDATED copies (ranked by `max(birthtimeMs, mtimeMs)`; DB copies open read-only and pass `PRAGMA quick_check` with the expected tables, JSON copies parse into `{ threads: [], settings: {} }`; invalid copies never count), and `-wal` / `-shm` sidecars go with their backup as one unit. Hivemind's own backup writers call `enforceBackupRetention()` (writer-side cap), which honours the initial gate: nothing historical is pruned until one explicit manual Preview → Clean (`autoCleanBackups` defaults `false`, then follows the user's toggle). `hivemind.db.last-good.bak` is refreshed weekly when healthy through `VACUUM INTO` an owned temp file + quick_check + atomic rename. The legacy `browser-profile/` folder is a manual-only, confirmed row matched by exact name equality (never `startsWith`, so `browser-profile-native/` is untouchable) and moved into the quarantine first.
- Safe-Wrapper: `analyzeBackups()` + `enforceBackupRetention()` + `hygieneLock` in `server/storage_hygiene.mjs`

### DAT-10: Attachment GC is fail-closed, tripwired and self-healing
- Applies-To: server/storage_hygiene.mjs, server/state_store.mjs, server/db_store.mjs, server/index.mjs, server/chat_import.mjs, server/backup_sync.mjs, web/storage_panel.js
- Guard: data_safety:attachment-gc-safe
- Rule: Attachment GC is opt-in (`autoCleanAttachments` defaults `false`). `StateStore` captures `bootProvenance` (`bootProvenanceOf()`) BEFORE defaults or auto-repairs run; an empty / missing database, a corrupt or missing state file, a last-good fallback, any record repair or a failing live `quick_check` disables attachment GC (temp cleanup still runs). `collectAttachmentRefs()` unions every managed attachment name (`/api/attachments/<file>` links and bare owned names) across the dirty in-memory `store.state`, the persisted SQLite `messages` / `threads` / `workers` / `kv` payloads, the RAW `compacted_archives.payload` rows (`scanCompactedArchivesRaw()`: strict `JSON.parse` per row, never `readCompactedArchives()`, which masks malformed rows as `[]`), JSON-mode `state.json` and the JSON side stores; any malformed row or query failure throws and aborts the sweep (fail closed). Only owned regular files (`img_`, `imp_`, `gen_`, `brw_`, `wiz_`) in `<dataDir>/attachments/` that are unreferenced and >= 7 days old are eligible; a reused content-addressed `imp_<hash>` is touched with `utimes`. An automatic sweep aborts (notice + manual preview required) when more than 50% of >= 20 attachments look orphaned. Nothing is unlinked during a sweep: files move into `<dataDir>/hygiene-trash/attachments/<runId>/` for 30 days; `GET /api/attachments/<file>` restores a quarantined file atomically, serves it and latches `autoCleanAttachments` off with a visible notice; the working folders of the Guided Project Creator and the local image generator (`attachments/wiz_stage_*`, `attachments/limg_stage_*`, never a link) count as temp files and are removed 24 hours after a crash left them behind; "Empty quarantine now" needs an explicit confirmation and re-checks references per file right before the final unlink. `GET /api/storage/summary` returns the exact breakdown (`reclaimableBytes`, `quarantinedBytes`, `protectedBytes`, `freedBytes`) plus a server-issued `planId` (10-minute TTL); `POST /api/storage/clean { planId, categories, action }` takes paths ONLY from that server-side plan (never from the client) and revalidates every file right before acting.
- Safe-Wrapper: `collectAttachmentRefs()` + `scanCompactedArchivesRaw()` + `createStorageHygiene().clean()` in `server/storage_hygiene.mjs`

### DAT-11: The Guided Project Creator writes only new folders and copies only its own images
- Applies-To: server/project_wizard.mjs, server/method_architect.mjs, server/v2_routes.mjs, server/index.mjs, web/project_wizard.js, web/method_step.js
- Guard: data_safety:wizard-scaffold-confined
- Rule: `validateTargetDir()` runs before anything is written and judges both the typed path and the real path of its deepest existing folder: relative, `..`, network, device and drive-root locations, system / AppData / credential folders, Hivemind's `dataDir` and any existing folder that is not empty are refused. `checkTarget()` also refuses a folder that already is a project, even an empty one, and `scaffold()` checks that again right before `addProject()`, so an existing Studio setup is never overwritten. Files are written with the `wx` flag, and a failed scaffold removes only what it created. An approved picture is a bare file name (`ATTACHMENT_NAME_RE`) read through `readConfinedImage()`: no links, real path inside `<dataDir>/attachments`, size cap, magic bytes. `readConfinedImage()` judges the text of a path before any file call, because a model can print `//host/share/x.png` and even `lstat` would contact that host. A concept run works in its own staging folder and its prompt never names the attachments folder, and a picture named in the reply is taken only from that staging folder or Antigravity's own `brain` folders. Closing the dialog cancels a seat run and an image API call alike, and nothing is saved afterwards. Git goes through `git()` with a per-command identity, no hooks and no signing; `add` runs only when the new folder has its own `.git`; nothing is ever pushed and no global setting changes. The wizard starts AI work only from the questions, concept and method routes, and refuses it under END NOW and WIND DOWN. The method route (`investigateMethod()`, v2.9.0) is one click that Cancel, Back and closing the dialog stop; its seats are read-only, work in a staging folder with copies of the approved pictures, and answer at most three questions (propose, challenge, one repair). It writes and approves nothing. An approval (`approveMethod()`) is bound to `hashInputs()` of the cleaned answers and the approved pictures by content, and to the hash of the contract; `scaffold()` reads both again before the first file is written and refuses a changed answer, picture or method with 409 `method_approval_stale`. The browser sends the proposal and the user's picks, never a contract: `contractFromProposal()` builds the policy on the server. Without an approval the new project gets an `unresolved` contract with no method and one blocking Wave 0 discovery task; `planned.md` comes from the contract, never from a built-in template. The contract is saved for the new project only (`saveContract()` right after `addProject()`): the wizard never changes the contract of an existing project.
- Safe-Wrapper: `validateTargetDir()` + `readConfinedImage()` + `contractForScaffold()` in `server/project_wizard.mjs`

### CTX-03: The Context meter honours the active CLI's single-turn byte cap
- Applies-To: server/context_meter.mjs, server/orchestrator.mjs, web/context_widget.js
- Guard: data_safety:context-meter-byte-cap
- Rule: `computeThreadContext()` takes `maxPromptBytes` and packs history under it minus the estimated frame (`estimateFrameBytes()`), exactly like `buildQueenContext()` / `directPrompt()` do, so `trimmedMessages`, `usedTokens` and `needsCompact` stay honest; `byteTrimmed` counts the older messages ONLY the byte cap drops. `orchestrator.threadContext()` passes `cliPromptMaxBytes(this.contextRunHint(thread))`. Whenever `byteTrimmed > 0` the Context pill is at least `warn` and the popover shows `byteCapNote()` (`data-ctx-bytecap`: "N older messages exceed this CLI's single-turn byte cap — compact to fold them cleanly"), so history is never silently dropped behind a green meter.
- Safe-Wrapper: `computeThreadContext({ maxPromptBytes })` in `server/context_meter.mjs` + `byteCapNote()` in `web/context_widget.js`

### CTX-01: Sends and dictation pin their owning thread before awaiting
- Applies-To: web/app.js, web/voice.js, web/capability_picker.js
- Guard: data_safety:thread-pinned-before-await
- Rule: `sendInner()` captures `origThreadId` before `await voice.stopDictate()` and re-verifies `S.threadId === origThreadId` after both dictation stop and `waitPendingAttachments()`, aborting instead of posting into a newly switched thread. It pins `sendThreadId` before posting the message, and a capability-picker card opens for THAT thread; `resolveCapPicker()` sends only to the pinned `origThreadId` (`capPickTarget()` in `web/capability_picker.js` verifies it still exists, else the send is cancelled with a notice) — never re-reading the focused `S.threadId`. v2.4.5: a thread switch made while a send is in flight is deferred, never dropped: `switchDraft()` records the box's owner in `S.draftOwner`, `sendInner()` decides `keepComposer` by `composerOwner()` (so the sent text leaves the sending thread's box), and `send()` / `startPlanRun()` call `settleDraftSwitch()` when they end, so the open thread gets its own parked draft back and the sent text is never left in, or parked over, another thread's draft. The origin check also runs for a null origin (send from an empty New chat / project) and again after the new thread is created; New Chat, project "+" and import move the box through `enterThreadDraft()` → `switchDraft()` before setting `S.threadId`; a capability picker's Cancel restores only into its own thread (the box when `composerOwner()` is that thread, else its parked draft via `restoreCapPickDraft()`) and a successful pick clears the sent text from that thread's parked draft (`clearCapPickParked()`), never touching another thread's box; `openForkedThread(sent, { ownerThreadId })` hands the box to a fork only for the owning main-composer send. Guard sources are read LF-normalized (`readSourceText()` in `tests/guards/_scan.mjs`), so CRLF checkouts never break guard regexes or mutation anchors.

### CTX-02: Per-project drafts, diff comments and New Chat stay project-scoped
- Applies-To: web/plan_panel.js, web/v2_ui_bridge.js, web/app.js, server/index.mjs, server/voice.mjs, server/orchestrator.mjs, web/voice.js
- Guard: data_safety:project-scoped-drafts
- Rule: `web/plan_panel.js` parks unsaved `planned.md` drafts per `projectId` (`parkedDrafts`), and `web/v2_ui_bridge.js` namespaces diff comments through `projectScopedKey()` using the active project scope. A New Chat / standalone chat never inherits the workspace's active project: in `web/app.js` links, permission, Direct model, `loadNotes()`, the notes hand-off thread and `startTerminal()` resolve the project with `currentProjectId()` (never `S.st.activeProjectId` / `activeProject()`), `startTerminal()` sends `noProject: true` when there is none, `loadNotes()` re-runs on every thread switch / New Chat, and `POST /api/terminal/start` in `server/index.mjs` starts an explicit empty / `noProject` request in the home folder instead of `store.state.activeProjectId`. v2.5.2: voice `send_to_queen` requires an explicit valid `threadId` (400/404), with no `voiceThread()` fallback and no `activeProjectId` read in `sendToQueen`, `hiveStatus`, or `handoffNotes`; `projectFor(null)` returns `null`; every `runProvider` launch passes a project path or per-thread `standaloneCwd(threadId)`, and `runProvider` throws on an empty `cwd`.
- Safe-Wrapper: `projectScopedKey()` in `web/v2_ui_bridge.js`

### CTX-04: The project pill links a standalone chat, and never moves any other chat
- Applies-To: web/app.js, web/chat_header.js
- Guard: data_safety:pill-links-standalone-only
- Rule: For a native chat outside every project (`standaloneThread()`: no `projectId`, no `importedFrom`) the top-bar project menu and Add project put THAT chat into the chosen project in place: it stays open, and git, plan, notes, Studio and Files follow. A project chat, an imported chat or no chat only switches through `selectProject()`. `projMenuItems()` is the one source of both `#projMenu` and the mirrored menu, and a failed link after a project was created is reported, never retried by creating it again.
- Safe-Wrapper: `standaloneThread()` + `linkThreadToProject()` + `projMenuItems()` in `web/app.js`

### BRW-01: Browser Data API uses flat POST payloads and re-verifies autofill origin
- Applies-To: web/browser_import_panel.js, web/browser_panel.js
- Guard: browser_privacy:flat-post-and-origin-check
- Rule: Browser Import and Password Vault calls to `api()` pass flat JSON payloads (never `{ method: "POST", body: ... }` double-wrapping), and `autofillLoginById()` re-verifies both active tab id and origin after async secret reveal before injecting credentials.

### BRW-02: Private tabs never fall back to persistent storage
- Applies-To: web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: browser_privacy:private-tabs-fail-closed
- Rule: Private Browser tabs fail closed whenever the native isolated (incognito) WebView2 surface is unavailable: `loadFront()` returns `false` with a toast for a private tab instead of loading it anywhere else (there is no other engine, BRW-03), and agent browsing never touches a private tab — `handleAgentRequest()` refuses `private` requests / tabs and the native agent commands reject ids in `private_tabs` (`agent_tab_allowed()`).

### BRW-03: One unified native browser engine
- Applies-To: server/browser_engine.mjs, server/index.mjs, server/agent_browser.mjs, web/browser_panel.js, web/browser_home.js, web/app.js
- Guard: browser_privacy:single-browser-engine
- Rule: Hivemind has exactly ONE browser engine: the user's native, signed-in WebView2 Browser in the main window. `server/browser_engine.mjs` keeps only pure URL-policy / prompt helpers and never spawns Chrome / Edge / Brave (no `child_process`, `--headless`, `--remote-debugging-port`, DevTools WebSocket or `createBrowserEngine`); `server/index.mjs` has no hidden-browser routes (`/api/browser/navigate|nav|input|viewport|stream|screenshot|close`) and `browseForAgent()` goes through `agentBrowser.openAndSnapshot()` (SSE `agent_browser_request` -> `POST /api/browser/agent-result`, bounded timeout) with an honest error block when no host answers; `web/browser_panel.js` has no `pictureLoad()`, screencast canvas or "live picture" fallback — a window without the native page (pop-out / plain tab) shows the "lives in the main Hivemind window" notice.
- Safe-Wrapper: `createAgentBrowser().request()` in `server/agent_browser.mjs` + `handleAgentRequest()` in `web/browser_panel.js`

### BRW-04: Agent browser actions stay token-scoped and approval-gated
- Applies-To: server/agent_browser.mjs, server/agent_browser_cli.mjs, server/browser_approvals.mjs, server/state_store.mjs, server/index.mjs, server/runners.mjs, src-tauri/src/native_browser.rs, web/app.js, web/settings_modal.js
- Guard: browser_privacy:agent-browser-gated
- Rule: Bees never receive `HIVEMIND_ACCESS_TOKEN` (BG-02); each CLI run gets its own 32-byte `HIVEMIND_BROWSER_TOKEN` from `mintRunBrowserEnv()` (only `HIVEMIND_BROWSER_*` env keys), revoked when the run ends, and accepted ONLY on `POST /api/agent-browser/action` and `/api/agent-browser/snapshot` (401 on every other route; those two routes accept nothing else). `startRun()` never mints a browser token for a read-only run. `runAction()` asks an approval before any non-`wait` action on a new origin and before every sensitive action (`sensitiveFromRequest()` + the native `needsApproval` preflight). One-time-code / OTP / 2FA fields, consent phrases (`authorize`, `grant access`, `allow access`, `continue as`) and every control on an `is_sign_in_page()` page are the once-only `password` kind in both native checks (`agent_preflight_js`, `AGENT_SUBMIT_JS`) and the server pre-check. `close()` expires waiting cards internally. v2.4.4 approval scopes (`server/browser_approvals.mjs`): `POST /api/agent-browser/approval { approvalId, decision }` takes `allow_once` (this one call only, nothing remembered), `allow_site` (origin: remembered in `settings.browserApprovals.allowedOrigins` + the chat scope; download: `allowedDownloadOrigins`), `allow_always` (the persisted `allowAllOrigins` / `allowAllDownloads` switch) or `deny`; bare `allow` stays compatible (`origin` = `allow_site`, other kinds = `allow_once`). Remembered scopes exist ONLY for `PERSISTABLE_APPROVAL_KINDS` (`origin`, `download`), are normalized / deduped / capped (`BROWSER_APPROVAL_ORIGIN_CAP` = 200), saved as one kv row (`setBrowserApprovals()`, DAT-06) and revocable in Settings › Safety › Agent Browser Permissions (`POST /api/agent-browser/permissions`: toggle off, per-origin revoke, `reset` which also clears in-memory chat approvals via `forgetApprovals()`). `ONCE_ONLY_APPROVAL_KINDS` (`password`, `purchase`) NEVER read the stored policy (`policyAllows()` is always false) and `normalizeApprovalDecision()` answers 400 for `allow_site` / `allow_always` on them, so password typing, sign-in/consent actions and checkout / payment ALWAYS ask `Allow once` / `Deny` every time. Purchase wording outranks a download link in both pre-checks, and a remembered download scope only re-calls the native step after the native preflight itself reported `download`. The native commands `browser_native_snapshot` / `browser_native_agent_action` sit behind `only_host()`, a strict action and key allowlist, `validate_agent_tab_id()` (background `agent-*` tabs only) and `validate_native_browser_url()`, and type with `Input.insertText` / click with real `Input.dispatchMouseEvent`.
- Safe-Wrapper: `createAgentBrowser().runAction()` in `server/agent_browser.mjs` + `mintRunBrowserEnv()` in `server/runners.mjs`

### BRW-05: Watch Agent shows the live agent tab only on a click
- Applies-To: server/agent_browser.mjs, server/index.mjs, web/app.js, web/browser_panel.js, web/watch_agent.js, web/index.html, web/styles.css
- Guard: browser_privacy:watch-agent-click-only
- Rule: Agents always work in their own background `agent-…` tab; `handleAgentRequest()` never switches the tab in front. While a bee's scoped token drives its tab, `runAction()` broadcasts `agent_browser_active` `{ active: true, tabId, url, action, threadId, label }` (`markActive()`, replayed on SSE reconnect via `listActive()`), and revoking the run's token broadcasts `{ active: false, tabId, threadId }` (`endActive()`). The main window shows an in-flow "Watch Agent" pill in `#watchAgentRow` right above `#composerBox` (no absolute / fixed overlay, `transition: none`, GPU-09 / GPU-10) for the current thread; the event only updates the pill, and ONLY a click on it (`watchAgentTab()`) surfaces the Browser (re-docks a popped Browser, keeps a visible docked pane where it is, else `setTab("browser")`) and calls `browserPanel.showAgentTab()`. Closing the agent tab hides the pill.
- Safe-Wrapper: `createWatchAgent()` in `web/watch_agent.js` + `watchAgentTab()` in `web/app.js`

### BRW-07: Agent browser tabs are per-bee isolated, serialized, and cleaned up on exit
- Applies-To: server/agent_browser.mjs, server/orchestrator.mjs, server/runners.mjs, server/index.mjs, web/browser_panel.js, web/browser_tabs.js, web/app.js
- Guard: browser_privacy:agent-tabs-per-bee
- Rule: Origin approvals stay per chat (`browserScope: thread:<id>`), but every bee drives its OWN background tab: `runProvider()` passes `browserTabKey: bee:<workerId>` through `mintRunBrowserEnv()` into `mintToken({ tabKey })`, and `tabIdForRecord()` maps it to `agent-bee-<10 hex>` (`beeTabId()`), so sibling bees in one thread never click, type, navigate or snapshot over each other; chat "open <url>" uses one `agent-chat-<10 hex>` tab per thread (`chatTabId()`), never one global `agent-chat` tab. Every page step on a tab runs through the per-tab async queue `withTabLock()` (approval prompts wait outside it). `DEFAULT_REQUEST_TIMEOUT_MS` (35 s) strictly exceeds `NATIVE_STEP_BUDGET_MS` (load 15 s + settle 0.4 s + snapshot 8 s + screenshot 2.5 s, mirroring the native `AGENT_LOAD_TIMEOUT` / `AGENT_SHOT_TIMEOUT`). When a bee's last token is revoked, `releaseTab()` sends `agent_tab_release` { tabId, threadId } to the host; `releaseAgentTab()` in `web/browser_panel.js` clears the tab's agent lock (`beeTabIds`) and closes it only when `agentTabReleaseDecision()` says nobody is watching it (a tab in front, pinned, playing, or brought to the front by Watch Agent / a click is kept and handed to normal sleep / LRU eviction), and `capIdleAgentTabs()` closes the oldest idle, unviewed agent tabs beyond `MAX_IDLE_AGENT_TABS`. Watch Agent (BRW-05) keeps working per tab id.
- Safe-Wrapper: `withTabLock()` + `tabIdForRecord()` in `server/agent_browser.mjs` + `releaseAgentTab()` in `web/browser_panel.js`

### BRW-06: Browser tabs and popups send a clean Chromium User-Agent
- Applies-To: src-tauri/src/native_browser.rs
- Guard: browser_privacy:clean-chromium-ua
- Rule: Every native Browser tab (`watch_page`) and popup (`guard_popup_webview`) reads its WebView2 default UA through `ICoreWebView2Settings2::UserAgent`, removes ONLY the `Edg/` / `EdgA/` / `EdgW/` / `EdgiOS/` token with the pure `strip_edge_ua_token()` (real `Chrome/<ver>`, `AppleWebKit` and `Safari` tokens kept, single spaces) and applies it with `SetUserAgent`; every tab / popup builder starts with the cached clean UA (`.user_agent(ua)`), which `seed_clean_user_agent()` reads (never writes) from the main window's own WebView2 at start-up, so the first tab is right from its first request and no page is ever reloaded for its UA. This stops "Choose Chrome" / "Download Chrome" / "Try another browser" nags without breaking sign-in. `BROWSER_UX_INIT_JS` additionally hides only Google's browser-download callout (`iframe[name="callout"][src*="ogs.google.com/widget/callout"]`, `div[aria-label*="Choose Chrome"]`, `div[data-promo-id*="chrome"]`) on Google hosts — never results, sign-in or site UI.
- Safe-Wrapper: `strip_edge_ua_token()` + `apply_clean_user_agent()` in `src-tauri/src/native_browser.rs`

### BRW-08: Agent steps are bound to the approved live origin and a live run
- Applies-To: server/agent_browser.mjs, server/index.mjs, web/browser_panel.js, src-tauri/src/native_browser.rs
- Guard: browser_privacy:agent-origin-bound
- Rule: Every non-navigate, non-wait agent step sends `expectedOrigin` (forwarded by `AGENT_ARG_KEYS` in `web/browser_panel.js`) to `browser_native_agent_action`, which checks live `location.origin` via `agent_origin_gate()` / `origin_mismatch()` before `agent_run_step()` runs and returns `{ ok: false, needsOrigin }` on mismatch. Server `runAction()` handles `needsOrigin` (and any snapshot whose live `res.url` moved origins) before `needsApproval`: mutating steps fail closed with 409 (no replay on stale refs), read-only steps re-ask an `origin` approval for the live origin before retrying once, and `pg.url` prefers live `res.url` over cached `pageUrl`. Every request checks `alive()` (`tokens.has(rec.hash) && !signal?.aborted`), `revokeToken()` expires waiting approval cards via `expireApprovalsOf(gone.id)`, and `/api/agent-browser/*` aborts pending approval waits on premature client disconnect (`!res.writableFinished`).
- Safe-Wrapper: `runAction()` in `server/agent_browser.mjs` + `origin_mismatch()` in `src-tauri/src/native_browser.rs`

### BRW-09: Agent tabs never open windows or user tabs
- Applies-To: src-tauri/src/native_browser.rs
- Guard: browser_privacy:agent-tabs-no-popups
- Rule: `.on_new_window()` in `src-tauri/src/native_browser.rs` checks `is_agent_opener(&popup_id)` as its first match arm and returns `NewWindowResponse::Deny`, so background `agent-*` tabs can never spawn desktop popup windows or orphan user tabs.
- Safe-Wrapper: `is_agent_opener()` in `src-tauri/src/native_browser.rs`

### BRW-10: Browser instructions match capability
- Applies-To: server/orchestrator.mjs, server/runners.mjs
- Guard: browser_privacy:browser-hint-parity
- Rule: Resumed Queen context unconditionally pushes `BROWSER_REMINDER` inside `if (resuming) {`, and one shared `browserCliHint()` helper (printing both PowerShell `& $env:HIVEMIND_BROWSER_NODE $env:HIVEMIND_BROWSER_CLI` and Bash `"$HIVEMIND_BROWSER_NODE" "$HIVEMIND_BROWSER_CLI"` forms, with no duplicated raw `"$HIVEMIND_BROWSER_NODE"` literals elsewhere in `server/orchestrator.mjs`) is injected into writable shell-capable runs in `launchWorker`, fresh `runSteered`, and fresh writable `directPrompt`, while skipped for read-only runs and `BROWSER_HINT_SKIP_RUNNERS`.
- Safe-Wrapper: `browserCliHint()` in `server/orchestrator.mjs`

### BRW-11: Only an explicit exit ends monitor fullscreen
- Applies-To: src-tauri/src/native_browser.rs, web/native_view.js, web/browser_panel.js, web/airspace.js, web/app.js
- Guard: browser_privacy:fullscreen-explicit-exit
- Rule: A Browser video leaves monitor fullscreen only through the page itself, the `exit_fullscreen` action, a tab switch / close, or a hide that carries `exitFullscreen: true` (a dialog opened or the Browser panel left the screen). The shell emits `{ kind: "fullscreen" }` BEFORE it resizes the window; a plain hide (menu, notice, drag, lens, tiny stage) that arrives in fullscreen is only remembered (`page_on_screen()`) and applies afterwards. The UI ignores every overlay reason except `modal` while fullscreen, re-sends the stage's place with `refit()` on every change, and never switches the layout profile because a video changed the window's shape. Only the tab in front may fill the monitor (`may_fill_monitor()`).
- Safe-Wrapper: `hide_ends_fullscreen()` + `page_on_screen()` in `src-tauri/src/native_browser.rs`, `FULLSCREEN_EXIT_REASONS` in `web/native_view.js`

### BRW-12: Scripts inside web pages never watch every change
- Applies-To: src-tauri/src/page_dock_init.js, src-tauri/src/page_state_init.js, src-tauri/src/native_browser.rs
- Guard: browser_privacy:page-scripts-stay-light
- Rule: An injected page script never observes `style`. The docking watcher runs for the page's whole life, so on YouTube it never observes a subtree: `page_dock_init.js` watches only the few elements that own a bar plus the `yt-*` page events and `SETTLE_MS` looks. On other sites comment, feed and player changes are ignored and scans that find nothing back off to `SCAN_MAX_MS`. The restore and Google-profile observers in `page_state_init.js` may watch a subtree because they are bounded: they end as soon as they have their answer, at the latest after `RESTORE_WAIT_MS` / 25 s, and every observer-driven layout read (`MutationObserver` and `ResizeObserver` alike) goes through the one `checkSoon()` throttle (`CHECK_EVERY_MS`). One batch looks at each element once per kind of change and at most `MAX_CHECKED` elements; a bigger flood just counts as one change.
- Safe-Wrapper: `startObserver()` + `movesBars()` in `src-tauri/src/page_dock_init.js`

### RMT-01: Remote approvals resolve the exact desktop card, once
- Applies-To: server/remote_gateway.mjs, server/v2_routes.mjs, server/orchestrator.mjs, web/remote_companion.js, web/v2_options_panel.js
- Guard: remote_companion:approvals-bound-to-cards
- Rule: The companion listener keeps exactly the 9 allowlisted `/remote/*` routes (docs/V2_REMOTE_SECURITY_SPEC.md). Every pending permission card (`offerPermissions()` → `notifyPermission({ type: "offered" })`) gets a SHA-256-bound single-use ticket whose `cwd` is a label, never a local path; `respondPermission()` notifies `resolved` so the desktop's own decision retires the ticket. A phone or desktop ticket decision is applied by `applyTicketDecision()`, which `consume()`s an approval with the exact bound spec BEFORE calling `respondPermission()` on that one card. `onAnswer` / `onStop` only resolve a pending choice card / stop a currently working non-Queen bee, and `diffs()` reports repo-relative paths with line counts only (`liveDiffSummary()`), never file contents.
- Safe-Wrapper: `applyTicketDecision()` + `liveDiffSummary()` in `server/v2_routes.mjs`

### RMT-02: Web Push stays opt-in, honest and secret-free
- Applies-To: server/v2_routes.mjs, web/v2_options_panel.js, web/remote_companion.js, web/remote_companion.html
- Guard: remote_companion:web-push-opt-in
- Rule: Opt-in Web Push is off by default (`enabled: false`, checkbox unchecked) and plain LAN mode stays 100% offline polling. Turning it on generates a P-256 VAPID key pair (`generateKeyPairSync("ec", { namedCurve: "prime256v1" })`) saved with file mode `0o600`; the public view never returns the private key or subscription endpoints / keys and reports `delivering: false` with the HTTPS + VAPID + browser-vendor push-service requirements, and the companion page never registers a service worker or calls an absolute URL.
- Safe-Wrapper: `createWebPushConfig()` + `generateVapidKeys()` in `server/v2_routes.mjs`

### RMT-03: Peer sync stays off by default with strict allowlist and token auth
- Applies-To: server/peer_collab.mjs, server/v2_routes.mjs, web/v2_options_panel.js
- Guard: remote_companion:peer-sync-hardened
- Rule: The LAN peer sync listener (`createPeerSyncServer()`) is created ONLY by the user's own `POST /api/v2/peers/sync/start` (never at startup) and binds `127.0.0.1` unless the user ticked the LAN box (`0.0.0.0`); Stop and `v2.close()` call `stop()`, which `closeAllConnections()`. It serves exactly `PEER_SYNC_ROUTES` (`POST /peer/join`, `GET /peer/shared`, `POST /peer/push`); every other method / path (or any query string) is a 404 and a missing / bad / revoked Bearer token is a 401. `/peer/join` is rate-limited (`PEER_JOIN_MAX_ATTEMPTS` per address per minute) before a one-time invite (`crypto.randomBytes`, `PEER_SYNC_INVITE_TTL_MS` = 5 minutes, kept in memory only, compared with `timingSafeEqual`, burned on use) is exchanged for a 32-byte per-peer token whose SHA-256 hash alone is stored atomically (mode `0o600`). Peers only read the plans / notes / thread summaries the user explicitly shared and may push a bounded snapshot of the same kinds (`PEER_PUSH_MAX_BYTES` = the one `PEER_TRANSFER_MAX_BYTES` ceiling, V2M-01); `server/peer_collab.mjs` never imports a shell, the vault, settings, the keystore or the raw database.
- Safe-Wrapper: `createPeerSyncServer()` + `createPeerSyncState()` in `server/peer_collab.mjs`

### V2M-01: Peer sync never truncates or wipes a snapshot, and its listener lifecycle is serialized
- Applies-To: server/peer_collab.mjs, server/v2_routes.mjs
- Guard: v2_modules:peer-sync-transfer-safe
- Rule: Pull, push and the listener share ONE validated ceiling, `PEER_TRANSFER_MAX_BYTES` (2 MiB >= 1 MiB, enough for `PEER_MAX_ITEMS` 50 x `PEER_ITEM_MAX_BODY` 16 KiB even fully JSON-escaped, `PEER_PUSH_MAX_BYTES` = it), so a valid collection never truncates. `peerFetchJson()` refuses (never slices) an oversized reply and never turns bad JSON into `{}`; `syncWithPeer()` returns `{ ok: false, error, status }` on ANY HTTP error, size overflow, parse failure or missing `items` array and calls `receive()` only with a validated array, so the last known-good received snapshot is never overwritten with `[]`; a push that would not fit is refused whole (never silently trimmed), and `/peer/push` 400s a snapshot without `items`. `createPeerSyncServer().start()` coalesces on an in-flight `pendingStart` and `stop()` awaits it, so a Stop during Start always closes the just-bound server (no leak). Re-pairing supersedes old identities: `addRemote()` prunes the received collection of any remote with the same origin or `hostId`, and `redeemInvite()` revokes + prunes older peer ids that joined with the same `clientId` (`pruneSupersededPeers()`).
- Safe-Wrapper: `syncWithPeer()` + `createPeerSyncServer()` in `server/peer_collab.mjs`

### V2M-02: Plugin upgrades are transactional and staged entries match what the frame can run
- Applies-To: server/plugins.mjs, server/v2_routes.mjs
- Guard: v2_modules:plugin-upgrade-transactional
- Rule: `commitInstall()` stages the plugin, validates the staged entry with `pluginEntryStagingError()` (<= `PLUGIN_ENTRY_MAX_BYTES` 512 KiB, an `.html` / `.htm` / `.js` extension, `.mjs` / `.cjs` and top-level `import` / `export` rejected with a clear message because the frame runs one classic `<script>`), then MOVES the working folder to `<id>.bak-<ts>` (never deletes it first), swaps the staged folder in, commits the registry (`recordInstall()` restores the previous in-memory record if the write throws) and only THEN deletes the backup. Any failure during the swap or the registry write restores the backup folder intact; a backup left by a crash is restored (or cleaned once the swap had finished) on the next registry start.
- Safe-Wrapper: `commitInstall()` + `pluginEntryStagingError()` in `server/plugins.mjs`

### V2M-03: Plugin sandbox open() never leaks a message listener
- Applies-To: web/plugin_sandbox.js, web/v2_options_panel.js
- Guard: v2_modules:plugin-sandbox-open-gen
- Rule: `createPluginHost()` keeps a monotonic per-plugin open generation (`openGen` / `bumpGen()`): `open()` takes its generation before awaiting the frame URL and, when a newer `open()` / `close()` / `closeAll()` bumped it meanwhile, returns `{ cancelled: true }` BEFORE mounting a frame or calling `createPluginMessageBridge()`, so concurrent opens never register a duplicate `window` `message` listener.
- Safe-Wrapper: `createPluginHost()` in `web/plugin_sandbox.js`

### V2M-04: CLI probes keep the last good snapshot and updates are verified under one shared per-CLI lock
- Applies-To: server/cli_lock.mjs, server/cli_watcher.mjs, server/v2_routes.mjs, server/runners.mjs, server/index.mjs, web/v2_options_panel.js
- Guard: v2_modules:cli-update-verified
- Rule: `probeCli()` checks `run().ok`: a failed, timed-out or flag-less `--help` keeps the last known-good capabilities and pending diff, sets `probeError` / `probeTimedOut` (persisted, shown in `status()`, retried on the next probe) and never emits an empty-flags diff that fakes a breaking change. v2.5.0: `server/cli_lock.mjs` owns the ONE frozen provider-seat → CLI map `SEAT_TO_CLI` (`claude` / `fable` → `claude`; `gclaude` / `gemini` / `agy` → `agy`; `codex` → `codex`; `opencode`, `cursor`, `grok`, `qwen`, `copilot`, `aider` → themselves; `seatToCli()` strips an `:account` suffix) — no second map (`PROVIDER_TO_CLI`, `gclaude: "claude"`) anywhere in `server/`. ONE `createCliLock()` instance (server/index.mjs) is shared by the runners (`configureCliLock()`), the v2 router and the CLI watcher; its `busy()` normalizes `store.state.workers` (only `working` / `queued` / `launching` / `starting`) and EVERY `runners.listRuns()` record (no status field: presence means active) SEPARATELY. `updateCli()` holds `cliLock.withLock(cliId, { op: "binary-update" })` (no closure-private `updating` Set; released in `finally`) across the install, the post-install re-probe and `persist()`, fails fast with `CLI_BUSY` (HTTP 409) while a bee / run uses the CLI or another mutation holds it, and reports `installExitOk` separately from `versionVerified`: only a re-probed NEW version is `status: "updated"` / `ok: true`; `"unchanged"` and `"unverified"` are `ok: false` (Update Now answers `unchanged` honestly as "already the latest"), then calls `onUpdated(cliId)` to invalidate model / plugin caches. `autoUpdateTick()` counts only verified upgrades in `updated` and lists the rest in `failed`. A run started while an update holds its CLI waits visibly (`waitFree()`, "Waiting for Claude Code update…", up to `CLI_WAIT_TIMEOUT_MS` = 150 s, stoppable) and `spawnWhenCliFree()` re-checks `cliLock.holder()` in the SAME synchronous tick as `spawn()` + `activeRuns.set()` (zero `await` in between). v2.5.0: `waitFree()` checks `signal.aborted` before EVERY `{ ok: true }` (an abort and a release in the same turn still answer `aborted`), `spawnWhenCliFree()` re-checks cancellation (`signal.aborted` / the queued record's `stopped`) and, for a writable run, the LIVE permission (`checkPermission` → `permissionRevalidator()`; the orchestrator's `writablePermissionCheck()`: Direct needs Turbo, bees need a non-Read-Only chat) in that same tick, so a confirmed Stop never lets a queued launch spawn and a chat downgraded to Read-Only while waiting cancels the stale writable launch (`permissionDowngraded`). `GET /api/v2/cli-updates/status`, `POST /api/v2/cli-updates/refresh | update-cli | config | upgrade-pin` consolidate the CLI & Model Updates screen; the legacy `/api/v2/cli-watcher/*` routes keep working.
- Safe-Wrapper: `createCliLock()` + `SEAT_TO_CLI` in `server/cli_lock.mjs` + `probeCli()` / `updateCli()` in `server/cli_watcher.mjs`

### V2M-05: Remote approvals surface failures, prune tickets and coalesce device writes
- Applies-To: server/remote_gateway.mjs, server/v2_routes.mjs
- Guard: v2_modules:remote-approvals-bounded
- Rule: After a phone decision, an `onApprove` / `onDeny` that throws or returns `{ ok: false }` marks the ticket `failed` (`markFailed()`, terminal, never re-decidable) and answers `502 { ok: false, reason: "apply_failed" }` — never a swallowed error behind `ok: true`. `createCommandApprovalStore()` `prune()`s on every create / decide / consume / listPending: stale pending / approved tickets become `expired` and at most `MAX_TERMINAL_TICKETS` (100) settled tickets are kept. The listener passes its already-verified device into `handleRemoteApprovals()` (no second verify per poll), and `createDeviceTokenStore().verify()` writes `remote_devices.json` only when `lastSeenAt` advanced >= `DEVICE_LAST_SEEN_SAVE_MS` (60 s); pair / revoke saves and `stop()` → `devices.flush()` persist the rest.
- Safe-Wrapper: `createCommandApprovalStore()` + `createDeviceTokenStore().flush()` in `server/remote_gateway.mjs`

### V2M-06: Account pool usage stays honest, fresh and monotonic
- Applies-To: server/account_pool.mjs, server/v2_routes.mjs
- Guard: v2_modules:account-usage-honest
- Rule: `finitePct()` returns `null` (unknown) for `null`, `undefined`, blank strings and booleans — never a `Number()`-coerced fake `0 %` — and clamps finite values to [0, 100]. Every freshness default uses the one `DEFAULT_USAGE_FRESHNESS_MS` (30 min; `combineMachineQuotas()` `staleMs` and `MACHINE_STALE_MS`). `createMachineQuotaStore().upsert()` is monotonic (`snap.updatedAt >= existing.updatedAt`): an older snapshot never overwrites a newer one (it returns the kept record with `ignoredOlder: true`). Removing an account deletes its in-memory `usage` entry.
- Safe-Wrapper: `finitePct()` + `createMachineQuotaStore()` in `server/account_pool.mjs`

### V2M-07: Chat import loads the listed transcript, streams the extra importers and reports failed saves
- Applies-To: server/chat_import.mjs, server/index.mjs
- Guard: v2_modules:chat-import-deterministic-bounded
- Rule: Duplicate chat candidates (one id in several folders) are ordered by ONE comparator, `compareCandidates()` (newest mtime, then `canonicalPathKey()` path tie-break), in both `scanImportableChats()` and `loadChat()` (`selectCanonicalCandidate()`; an explicit `file` among the candidates wins), so clicking a listed chat loads that exact transcript. `parseFlexibleTranscript()` feeds records through `createFlexibleFeeder()`, so a one-line JSONL transcript imports its single record. The summary cache key of an OpenCode session includes `openCodeSiblingFingerprint()` (count + newest mtime of its `message/` and `part/` folders and files). The Qwen / Copilot / Aider / OpenCode importers read asynchronously: JSONL and Aider stream line by line (`streamLines()`, yielding), whole JSON documents are read with `fs.promises` and parsed only up to `DOC_JSON_MAX_BYTES` (32 MiB) — no blocking 64 MiB `readFileSync` — and pasted images held in RAM while a log streams share one `PENDING_IMAGE_RAM_MAX` (32 MiB) budget (past it they stay placeholders). `autoImportChats()` reports a throwing final `store.save()` as `ok: false` + `saveError` + `unsaved`, never `imported: N`.
- Safe-Wrapper: `compareCandidates()` + `selectCanonicalCandidate()` + `createFlexibleFeeder()` in `server/chat_import.mjs`
