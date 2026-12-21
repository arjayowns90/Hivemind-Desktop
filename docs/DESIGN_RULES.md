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
`### <RULE-ID>: <Short Title>` heading followed by `- Applies-To:`, `- Guard:`, `- Rule:` and an optional
`- Safe-Wrapper:` line.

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
- Rule: The Ad & Tracker Blocker registers at most `ADBLOCK_MAX_SCOPED_PATTERNS` (250) WebView2 filters, built in Rust by `scoped_adblock_patterns()` as only `https://<host>/*` + `https://*.<host>/*` for validated, non-loopback hosts (`server/adblock_rules.mjs` mirrors the same cap); domains past the cap go through per-tab CDP `Network.setBlockedURLs` (re-pushed on navigation and cleared on allowlisted / loopback pages). Inside the `WebResourceRequested` handler the check is in-memory only — an atomic `enabled` flag, a non-blocking `try_read()` and the pure `adblock_decision()` (no `.lock()`, IPC, HTTP, CDP or `emit`) — and never blocks top-level documents, loopback or allowlisted sites; blocked requests get a 403 and bump an atomic counter read by `browser_native_adblock_stats`. Cosmetic `##selector` rules are strictly validated (no braces, `@import`, `url(` / `expression(`) and live in one `<style id="hmd-adblock-cosmetic">` that is removed at once when disabled or the site is allowlisted.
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
- Rule: `web/airspace.js` watches every modal (`#modalBack`, `dialog[open]`, `#lightbox`, …) and, as a safety net, every flat menu that could NOT be mirrored (`.ctx-menu`, `.menu`, `[role='menu']` without `data-overlay-mirror="1"`), plus the 4 × 4 point probe, drag and auto-hide checks, so the native Browser page yields to them; popovers are handled by MNU-07 instead (in-flow, clamped or mirrored), never by a freeze.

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
- Rule: Single-panel stage panes (`browser`, `chat`, `diffs`, `terminal`, `plan`, `board`, `arcade`, `scheduled`, `sketch`) hide `.dock-head` via `data-stage="solo"`.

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
- Applies-To: web/styles.css, web/side_preview.js, web/bees.js
- Guard: menus_overlays:no-resting-scrollbars
- Rule: `web/styles.css` never uses bare two-axis `overflow: auto|scroll` or `overflow-x: auto|scroll` (use `overflow-y: auto; overflow-x: hidden`); sidebar / dock scroll areas (`.dock-body.scroll`, the Bees sections, `.sp-body`) set `scrollbar-width: none` so no scrollbar paints at rest or on hover, while wheel / touch / keyboard scrolling keep working; a zoomed Side Preview image pans on both axes through `panHost()` / `panBy()` (drag, wheel, Shift+wheel, arrow keys) inside an `overflow: hidden` box.
- Safe-Wrapper: `panHost()` / `panBy()` in `web/side_preview.js`

### MNU-09: Strips drag from empty space, never a visible grip
- Applies-To: web/browser_panel.js, web/browser_strip.js, web/flex_dock.js, web/quick_launch.js, web/index.html, web/hold_move.js, web/styles.css
- Guard: menus_overlays:no-visible-drag-grips
- Rule: The Browser Tabs / Address strips, fixed-height dock boxes, the Quick Launch bar and the inline Commands strip render no `⋮⋮` grip (`br-strip-grip`, `dock-box-grip`, `ql-grip`, `cmd-grip`); each is dragged from its own empty space (`wireStripDockDrag()`, the Quick Launch bar `pointerdown`, and `[data-drag-space]` strips picked up by `web/flex_dock.js`), so nothing loses dragability. In-page `page_dock_init.js` docking grips are separate and stay.
- Safe-Wrapper: `data-drag-space="<panel>"` + `DRAG_SPACE_SKIP` in `web/flex_dock.js`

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
- Rule: `createCliWatcher()` defaults `autoUpdateEnabled` to `false`; only the user's own toggle (`POST /api/v2/cli-watcher/config`) persists it in `cli_watcher_state.json`. `updateCli()` runs exactly `npm install -g <npmPackage>@latest` for an allowlisted `WATCHED_CLIS` entry with a valid `npmPackage`, through `execHiddenAsync` (BG-01..BG-03), only AFTER `canAutoUpdate()` allowed it (never while pinned or while a bee uses that CLI; a manual Update Now passes `forceManual: true` but is still blocked by pins / busy bees), records `previousVersion` and re-probes the CLI. The 6-hour background check (`startAutoUpdateTimer()`) is `.unref()`'d, does nothing at all (no probe, no network) unless auto-update is on, and `v2.close()` stops it.
- Safe-Wrapper: `updateCli()` + `autoUpdateTick()` in `server/cli_watcher.mjs`

---

## Mechanism: Audio

Windows Volume Mixer branding (`src-tauri/src/audio_branding.rs`) renames only our own audio sessions, driven by
Core Audio events on one MTA worker thread.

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
- Rule: The AI Head lip-sync level (`voice.getOutputLevel()`) comes from `createOutputLevelMeter()` in `web/voice_level.js`, which never creates a sound of its own (no `createOscillator`, `createBufferSource`, `new Audio(` or `speechSynthesis.speak`): GPT Voice's remote stream is measured analyser-only (`tapStream()`, never connected to `destination`), each OpenAI / Edge / Kokoro / Piper sentence `<audio>` is routed element -> `AnalyserNode` -> `destination` only when the context is running (`tapElement()`, else it plays untapped), and the Windows voice drives a decaying word-boundary envelope (`pulseWord()` from `onboundary`). `web/app.js` feeds `head.setAudio()` from that level per frame - never a hardcoded constant.
- Safe-Wrapper: `createOutputLevelMeter()` in `web/voice_level.js`

### AUD-07: Volume Mixer keeps our icon and both sliders permanently
- Applies-To: src-tauri/src/audio_branding.rs
- Guard: audio:mixer-icon-and-anchors
- Rule: `SetIconPath` gets a real standalone `.ico` (`include_bytes!("../icons/icon.ico")` written once, atomically, to `<dataDir>\hivemind-mixer.ico` by `ensure_mixer_icon()`; only if that fails the `"<exe>,0"` fallback, never with a `\\?\` prefix), because `"<exe>,0"` left the Edge logo in the Windows 10 Settings mixer and EarTrumpet. Every session we brand gets an `IAudioSessionEvents` watch whose `OnDisplayNameChanged` / `OnIconPathChanged` / `OnGroupingParamChanged` only post `Msg::Rebrand` (Chromium overwrites the brand after `OnSessionCreated`) and whose `OnSessionDisconnected` / expiry posts `Msg::Forget`; `Brander::drop` unregisters every watch. `open_anchors()` holds two silent anchor sessions (Main + Browser, `ANCHOR_KINDS`) on the default render endpoint: `IAudioClient::Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, mix format, Some(&group guid))`, the `WAVEFORMATEX` freed with `CoTaskMemFree`, branded through `GetService::<IAudioSessionControl>()`, NEVER `Start()`ed (zero CPU, zero audio), reopened when the default endpoint changes and released in `Brander::drop` before `CoUninitialize`.
- Safe-Wrapper: `mixer_icon_path()` + `open_anchors()` in `src-tauri/src/audio_branding.rs`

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
- Rule: Every rule sits under a `## Mechanism:` section with a unique `### <RULE-ID>: <Title>` heading and non-empty `Applies-To:`, `Guard:` and `Rule:` lines.

### WRK-08: Pre-ship checklist
- Applies-To: src-tauri/**, web/**, server/**, scripts/**
- Guard: MANUAL
- Rule: Before shipping, answer the GPU-00 gate, run `node scripts/run_guards.mjs`, `node --test tests/v131_gpu_design_rules.test.mjs`, `cargo test` in `src-tauri/` (0 warnings), `node scripts/check.mjs` and `node scripts/tdz_audit.mjs`, and never commit personal usernames, local user paths or private repository names into this public repo.

### WRK-09: Check, build, CI and release gates run the guards first
- Applies-To: scripts/run_guards.mjs, scripts/check.mjs, scripts/publish_release.mjs, package.json, src-tauri/tauri.conf.json, .github/workflows/**
- Guard: gates:run-guards-wired
- Rule: Local checks (`scripts/check.mjs`), npm test/build scripts, Tauri `beforeBuildCommand`, GitHub CI workflows, and the publish path of `scripts/publish_release.mjs` all run `node scripts/run_guards.mjs` first (via `runGuardsGate()` in Node scripts) and stop on a non-zero exit so regressions are physically blocked before shipping.
- Safe-Wrapper: `runGuardsGate()` in `scripts/run_guards.mjs`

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
- Rule: The Start button and the Start Work timer both go through ONE entry point (`POST /api/planned/start-run` → `startPlanRun()` → `orchestrator.startPlanRun()`) with ONE shared wave prompt (`planRunPrompt()`); one persisted per-project `planRun` record lives in the state store. Auto-advance happens only in the orchestrator's turn-exit hook (`planTurnExit()` → `advancePlanRun()` from the `handleMessage` / `decide` `finally`) and only when the protocol is Normal / Full Tilt, the turn ended cleanly (not stopped, not an error), no plan approval / question / permission card waits (never auto-approved), the thread is not quota-paused and no update hold is active. It stops after `PLAN_RUN_MAX_ZERO_PASSES` (2) passes in a row without checklist progress or `PLAN_RUN_MAX_ATTEMPTS` (3) attempts on one wave; Wind Down parks it (Start resumes), End Now and an explicit chat Stop clear it, an error turn stops it with a notice, and an app restart loads every armed run as `paused_on_restart` (`active: false`) so no bee is ever spawned on boot.
- Safe-Wrapper: `orchestrator.startPlanRun()` + `planRunPrompt()` in `server/orchestrator.mjs`

### WRK-13: Routing follows Model Controls order
- Applies-To: server/router.mjs, server/orchestrator.mjs, server/grammar.mjs
- Guard: workers:router-order-only
- Rule: Automatic routing in `server/router.mjs` picks the FIRST capable, eligible, non-SAVE seat with headroom in the user's Model Controls drag order: `groupOf()` never demotes a BURN / NORMAL seat on the weekly pace line (`weeklyDelta`), and `pickForTask()` never re-orders `CHEAP_TASKS` (read / research / summarize / boilerplate) through a local → budget → pool tier cascade. Only these may move a pick: the SAVE lock, exhausted caps (98 % hard cap, 85 % Claude 5h worker reserve), capability matching (`SPECIALIZED_TASKS`), the consumer `claude.exe` concurrency-full spill to the next seat, the opt-in `preferSafePoolsForLoops` loop bias, and manual `/g /o /a /f /n /q` overrides.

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
- Rule: `buildAgyArgs()` passes `--input-format stream-json --output-format stream-json` (never `--input-format text`, whose ~64 KB scanner cut off the trailing user message) and the agy run writes exactly one NDJSON user event on stdin (`agyStdinLine()`: `{"event":"user","message":{"role":"user","content":<prompt>}}` + newline), so `CLI_PROMPT_MAX_BYTES.agy` stays >= 180 KB (256 KB). `runQueenUnlocked()` routes every fast turn through `preferWarmQueenTier()`: a thread whose latest Queen reply came from a warm resumed Deep Queen session stays on it instead of cold-switching to a Fast Coordinator with no warm session there (a brand-new thread, or one already warm on the coordinator, keeps the fast tier). `buildQueenContext()` never drops the newest `RECENT_TURNS_KEPT` turns while static boilerplate stays: when the byte cap is tight it first trims the thread index, then skill summaries, before packing history.
- Safe-Wrapper: `agyStdinLine()` in `server/runners.mjs` + `preferWarmQueenTier()` in `server/orchestrator.mjs`

---

## Mechanism: Data & Isolation

User transcripts, backups, project-scoped drafts, thread sends, and private Browser sessions are protected by explicit
wrappers so async waits, exits, retries, or fallback paths never lose or leak data.

### DAT-01: Compaction never deletes stored messages
- Applies-To: server/state_store.mjs, server/index.mjs
- Guard: data_safety:non-destructive-compaction
- Rule: Before `setMessages()` replaces a thread's message list with a compacted summary, it archives the pre-compaction transcript in `compactedArchive` (exposed read-only via `GET /api/threads/:id/compacted-archive`) so original turns remain recoverable.

### DAT-02: Every exit path requests a bounded state flush before force-kill
- Applies-To: src-tauri/src/lib.rs, server/index.mjs
- Guard: data_safety:bounded-shutdown-flush
- Rule: `kill_backend()` invokes `flush_backend_before_kill()` (bounded timeout `POST /api/shutdown` with the launch token) before forcing process-tree termination, and `server/index.mjs` flushes pending state on `POST /api/shutdown`.
- Safe-Wrapper: `flush_backend_before_kill()` in `src-tauri/src/lib.rs`

### DAT-03: Every persistent store is registered in the backup manifest
- Applies-To: server/backup_sync.mjs
- Guard: data_safety:backup-stores-manifest
- Rule: `server/backup_sync.mjs` exports `BACKUP_STORES` (`browser_data.json`, `scheduled_tasks.json`, `workflows.json`, `workflow_runs.json`) and bundles/restores them alongside the database, vault, and managed attachments while staying compatible with v1 legacy backups.

### DAT-04: No personal literals in shipped defaults
- Applies-To: server/**, web/**, src-tauri/src/**, scripts/**
- Guard: data_safety:no-personal-literals
- Rule: Shipped code and defaults use neutral values (Stop Work defaults to `17:00`; a stored untouched legacy personal default migrates once on load); `server/`, `web/`, `src-tauri/src/` and `scripts/` never contain the retired personal time default, a hardcoded `C:\Users\<name>`-style user-profile folder outside the generic placeholder allowlist (`user`, `yourname`, `alice`, `bob`, `test`, `example`, `dev`, `admin`, `name`, `me`, `default`, `public`), or the current OS account's user folder; use `os.homedir()` / `%USERPROFILE%` instead.

### CTX-01: Sends and dictation pin their owning thread before awaiting
- Applies-To: web/app.js, web/voice.js
- Guard: data_safety:thread-pinned-before-await
- Rule: `sendInner()` captures `origThreadId` before `await voice.stopDictate()` and re-verifies `S.threadId === origThreadId` after both dictation stop and `waitPendingAttachments()`, aborting instead of posting into a newly switched thread.

### CTX-02: Per-project drafts, diff comments and New Chat stay project-scoped
- Applies-To: web/plan_panel.js, web/v2_ui_bridge.js, web/app.js, server/index.mjs
- Guard: data_safety:project-scoped-drafts
- Rule: `web/plan_panel.js` parks unsaved `planned.md` drafts per `projectId` (`parkedDrafts`), and `web/v2_ui_bridge.js` namespaces diff comments through `projectScopedKey()` using the active project scope. A New Chat / standalone chat never inherits the workspace's active project: in `web/app.js` links, permission, Direct model, `loadNotes()`, the notes hand-off thread and `startTerminal()` resolve the project with `currentProjectId()` (never `S.st.activeProjectId` / `activeProject()`), `startTerminal()` sends `noProject: true` when there is none, `loadNotes()` re-runs on every thread switch / New Chat, and `POST /api/terminal/start` in `server/index.mjs` starts an explicit empty / `noProject` request in the home folder instead of `store.state.activeProjectId`.
- Safe-Wrapper: `projectScopedKey()` in `web/v2_ui_bridge.js`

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
- Applies-To: server/agent_browser.mjs, server/agent_browser_cli.mjs, server/index.mjs, server/runners.mjs, src-tauri/src/native_browser.rs
- Guard: browser_privacy:agent-browser-gated
- Rule: Bees never receive `HIVEMIND_ACCESS_TOKEN` (BG-02); each CLI run gets its own 32-byte `HIVEMIND_BROWSER_TOKEN` from `mintRunBrowserEnv()` (only `HIVEMIND_BROWSER_*` env keys), revoked when the run ends, and accepted ONLY on `POST /api/agent-browser/action` and `/api/agent-browser/snapshot` (401 on every other route; those two routes accept nothing else). `runAction()` asks a one-time per-origin approval per chat scope before any non-`wait` action on a new origin, and password / credential typing, downloads and checkout / payment / purchase actions ALWAYS need an explicit approval (`sensitiveFromRequest()` + the native `needsApproval` preflight). The native commands `browser_native_snapshot` / `browser_native_agent_action` sit behind `only_host()`, a strict action and key allowlist, `validate_agent_tab_id()` (background `agent-*` tabs only) and `validate_native_browser_url()`, and type with `Input.insertText` / click with real `Input.dispatchMouseEvent`.
- Safe-Wrapper: `createAgentBrowser().runAction()` in `server/agent_browser.mjs` + `mintRunBrowserEnv()` in `server/runners.mjs`

### BRW-05: Watch Agent shows the live agent tab only on a click
- Applies-To: server/agent_browser.mjs, server/index.mjs, web/app.js, web/browser_panel.js, web/watch_agent.js, web/index.html, web/styles.css
- Guard: browser_privacy:watch-agent-click-only
- Rule: Agents always work in their own background `agent-…` tab; `handleAgentRequest()` never switches the tab in front. While a bee's scoped token drives its tab, `runAction()` broadcasts `agent_browser_active` `{ active: true, tabId, url, action, threadId, label }` (`markActive()`, replayed on SSE reconnect via `listActive()`), and revoking the run's token broadcasts `{ active: false, tabId, threadId }` (`endActive()`). The main window shows an in-flow "Watch Agent" pill in `#watchAgentRow` right above `#composerBox` (no absolute / fixed overlay, `transition: none`, GPU-09 / GPU-10) for the current thread; the event only updates the pill, and ONLY a click on it (`watchAgentTab()`) surfaces the Browser (re-docks a popped Browser, keeps a visible docked pane where it is, else `setTab("browser")`) and calls `browserPanel.showAgentTab()`. Closing the agent tab hides the pill.
- Safe-Wrapper: `createWatchAgent()` in `web/watch_agent.js` + `watchAgentTab()` in `web/app.js`

### BRW-06: Browser tabs and popups send a clean Chromium User-Agent
- Applies-To: src-tauri/src/native_browser.rs
- Guard: browser_privacy:clean-chromium-ua
- Rule: Every native Browser tab (`watch_page`) and popup (`guard_popup_webview`) reads its WebView2 default UA through `ICoreWebView2Settings2::UserAgent`, removes ONLY the `Edg/` / `EdgA/` / `EdgW/` / `EdgiOS/` token with the pure `strip_edge_ua_token()` (real `Chrome/<ver>`, `AppleWebKit` and `Safari` tokens kept, single spaces) and applies it with `SetUserAgent`; later tab / popup builders start with the cached clean UA (`.user_agent(ua)`). This stops "Choose Chrome" / "Download Chrome" / "Try another browser" nags without breaking sign-in. `BROWSER_UX_INIT_JS` additionally hides only Google's browser-download callout (`iframe[name="callout"][src*="ogs.google.com/widget/callout"]`, `div[aria-label*="Choose Chrome"]`, `div[data-promo-id*="chrome"]`) on Google hosts — never results, sign-in or site UI.
- Safe-Wrapper: `strip_edge_ua_token()` + `apply_clean_user_agent()` in `src-tauri/src/native_browser.rs`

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
- Rule: The LAN peer sync listener (`createPeerSyncServer()`) is created ONLY by the user's own `POST /api/v2/peers/sync/start` (never at startup) and binds `127.0.0.1` unless the user ticked the LAN box (`0.0.0.0`); Stop and `v2.close()` call `stop()`, which `closeAllConnections()`. It serves exactly `PEER_SYNC_ROUTES` (`POST /peer/join`, `GET /peer/shared`, `POST /peer/push`); every other method / path (or any query string) is a 404 and a missing / bad / revoked Bearer token is a 401. `/peer/join` is rate-limited (`PEER_JOIN_MAX_ATTEMPTS` per address per minute) before a one-time invite (`crypto.randomBytes`, `PEER_SYNC_INVITE_TTL_MS` = 5 minutes, kept in memory only, compared with `timingSafeEqual`, burned on use) is exchanged for a 32-byte per-peer token whose SHA-256 hash alone is stored atomically (mode `0o600`). Peers only read the plans / notes / thread summaries the user explicitly shared and may push a bounded (`PEER_PUSH_MAX_BYTES` = 64 KB) snapshot of the same kinds; `server/peer_collab.mjs` never imports a shell, the vault, settings, the keystore or the raw database.
- Safe-Wrapper: `createPeerSyncServer()` + `createPeerSyncState()` in `server/peer_collab.mjs`
