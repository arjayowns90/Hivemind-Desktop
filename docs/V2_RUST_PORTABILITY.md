# v2.0 Rust Portability Audit (Int 3)

Scope: `src-tauri/Cargo.toml` and every file in `src-tauri/src/`. This is a read-only audit: no code was changed.
All line numbers were checked against the tree at v1.3.36 + v2 integration work-in-progress. Tauri 2.13.0, wry 0.58.2, windows 0.62.2, webview2-com 0.39.1.

---

## 0. v2.0 Preview blocker status: all 8 FIXED

Every fix is non-Windows only: every `#[cfg(windows)]` path, every `#[tauri::command]` name and signature, and `Cargo.toml` are unchanged (zero new crates, std only, no shell, no `libc`, no `unsafe`). The line numbers in §2-§6 below are from the original audit and predate these fixes.

| # | Blocker | Status | Fix |
|---:|---|---|---|
| 1 | §4.1 data dir | **FIXED** (Beta-1) | `data_dir()` resolves `~/Library/Application Support/HivemindDesktop` on macOS (matching `server/state_store.mjs`). Linux stays on `$XDG_CONFIG_HOME`/`~/.config/HivemindDesktop`. `HIVEMIND_DESKTOP_DATA_DIR` still overrides everything. |
| 2 | §4.2 Node discovery | **FIXED** (Beta-1) | After `PATH`, `find_node` also checks `/opt/homebrew/bin/node`, `/usr/local/bin/node`, `/usr/bin/node`, `~/.volta/bin/node` and the newest `~/.nvm/versions/node/*/bin/node` (`unix_node_fallback`). The `$SHELL -lc` fallback is not added. |
| 3 | §4.4 test portability | **FIXED** (Beta-1) | The `handoff.rs` aside-name test builds its path from `std::env::temp_dir()`. |
| 4 | §4.5 backend shutdown | **FIXED** (Beta-1) | On `cfg(unix)`, `spawn_backend` uses `CommandExt::process_group(0)`. `kill_backend` sends `/bin/kill -TERM -- -<pid>`, polls up to 1.5 s, sends `-KILL` to the group, then runs the existing `child.kill()`/`wait()`. |
| 5 | §4.7 built-in browser gate | **FIXED** (Beta-1) | `browser_native_open` returns `Err` on macOS/Linux, so no tab opens without the security hooks. |
| 6 | §4.3 native pickers | **FIXED** (Beta.2) | `pick_folder_native`, `pick_files_native` and `pick_image_or_folder_native` (behind the unchanged `win_pick_folder`, `win_pick_files`, `win_pick_image_or_folder` commands) use `mod unix_dialogs` in `lib.rs`. **macOS:** `/usr/bin/osascript -e` with `choose folder`, `choose file ... with multiple selections allowed`, and `choose file ... of type {"public.image"}`. Prompt text goes through `applescript_safe_text` (strips `"`, `\` and control chars, max 80), so a title can never close the literal. Error `-128` = cancel. **Linux and other Unix:** `zenity` (`--file-selection`, `--directory`, `--multiple`, `--separator=<newline>`, image `--file-filter`), then `kdialog` (`--getexistingdirectory`, `--getopenfilename --multiple --separate-output`). Exit 1 = cancel. The only error case is when neither tool is installed. Cancel returns `Ok(None)` / `Ok(vec![])`. Image-or-folder shows an image dialog first. If that one is cancelled, it shows a "choose a folder instead" dialog, because neither backend can pick both kinds in one panel. |
| 7 | §4.5 single instance | **FIXED** (Beta.2) | `another_instance_running` (non-Windows) calls `acquire_unix_instance_lock(&data_dir)`. It runs `OpenOptions::create_new` on `<data_dir>/hivemind.lock` and writes `std::process::id()`. If the file already exists, it reads the PID and checks it with `/bin/kill -0 <pid>`. A live PID means `run()` exits before a second backend starts. A dead, corrupt or own PID means a stale lock: it is removed and `create_new` is retried once. The `InstanceLock` guard sits in `UNIX_INSTANCE_LOCK` and is dropped on `RunEvent::Exit`. `Drop` removes the file only while it still holds our PID. A data-dir override gets its own lock automatically. The pure core `acquire_instance_lock_with` has a unit test (acquire, refuse while alive, stale and corrupt recovery, Drop cleanup) that runs on every OS. |
| 8 | §4.6 splash and first frame | **FIXED** (Beta.2) | The shared `apply_first_frame_background` runs on `main` and pop-outs on every OS. Off Windows it uses `#18191c` (`Color(24, 25, 28, 255)`, the app's `--bg`). Windows keeps its existing `DARK_WINDOW_BG` and the guard is unchanged. The transparent full-monitor splash is created only on `#[cfg(windows)]`. macOS/Linux show `main` directly once the backend is ready: `set_cloak` is `false`, so there is no jigsaw, and `finish_reveal` runs at once. A non-Windows boot error still creates the splash, so the message and the Quit button stay visible. |

**Remaining post-Preview full-parity work (not a Preview blocker):**
- **Native built-in browser backend** (§4.7): WKWebView (macOS) and WebKitGTK (Linux) navigation, sub-frame, loopback-isolation, download and permission hooks, plus snapshots. Until then the browser stays gated off.
- **Keychain / libsecret bridge** (§4.8): only needed if Node `server/platform.mjs` / `keystore.mjs` (POSIX AES-256-GCM + 0600 key file) turns out not to be enough. If so, add a Rust command.
- **Real Mac/Linux CI runtime verification**: run the pickers, lockfile, first frame and boot on real macOS and Linux hardware/runners. Then drop `continue-on-error` from the Preview CI and release jobs (§5). The Beta.2 non-Windows code passed 73/73 Rust tests on Windows and has not yet been compiled or run on macOS or Linux runners (GitHub Actions CI will run the first real Mac/Linux compile check).
- Microphone permission (§4.9), and a single NSOpenPanel for image-or-folder on macOS (canChooseFiles + canChooseDirectories), if the two-step dialog is not good enough.

---

## 1. Summary status

**The crate already compiles on macOS.** `cargo check --all-targets` (lib, bin and unit tests) was run against
`aarch64-apple-darwin` and `x86_64-apple-darwin` and finished with **0 errors**: 60 warnings on the lib and 15 on the lib tests, all dead-code
or unused-variable warnings caused by Windows-only callers. Every Win32 and WebView2 call is already behind `#[cfg(windows)]`, and
every command has a `#[cfg(not(windows))]` stub. There is **no `target_os` gate anywhere**, so Linux goes through exactly the same
`not(windows)` code as macOS. Linux was not compiled locally because the GTK/WebKitGTK `-sys` build scripts need `pkg-config` plus
the system `.pc` files. `ci.yml` covers that on `ubuntu-latest`.

"Compiles" is not the same as "works". Section 4 lists the original blockers for the v2.0 Preview where the non-Windows stub was wrong
or missing (all fixed now, see §0).

| File | Lines | Compiles on macOS/Linux today | Windows-only share | Notes |
|---|---:|---|---|---|
| `boot_progress.rs` | 185 | Yes, fully portable | none | Pure logic. |
| `handoff.rs` | 429 | Yes | Win32 module `win` (180-284) | Pure helpers are shared. **One unit test fails on Unix** (§4.4). |
| `centered_resize.rs` | 513 | Yes | Subclass and HWND paths (58-70, 239-370) | Non-Windows `install_centered_resize` is a no-op (372-373). |
| `audio_branding.rs` | 574 | Yes | Entire `imp` module (93-399) | `start`/`stop` are no-ops off Windows (88-91). |
| `main.rs` | 175 | Yes | Job Object plus `CREATE_NO_WINDOW` relay | The relay is only ever invoked on `win32` (`server/subprocess.mjs`). |
| `lib.rs` | 3143 | Yes | 41 `#[cfg(windows)]` gates, 22 stubs, 2 `cfg!(windows)` | Holds 5 of the 6 Preview blockers. |
| `native_browser.rs` | 3112 | Yes | 30 `#[cfg(windows)]` gates, 14 stubs | Tabs open on WKWebView/WebKitGTK **without the security hooks** (§4.3). |

---

## 2. Windows-only inventory (file by file)

Classes: **P** = must work for the v2.0 Preview · **N** = safe no-op stub on Mac/Linux · **B** = needs a platform backend (post-Preview parity).

### `src-tauri/src/lib.rs`

| Lines | Item | Windows API / dependency | Non-Windows today | Class |
|---|---|---|---|---|
| 80-81 | `CREATE_NO_WINDOW` const | process creation flag | not compiled | N |
| 301-310, 1650-1719 | `win_set/get_start_with_windows` → `mod autostart` | Registry `HKCU\…\Run`: `RegCreateKeyExW`, `RegSetValueExW`, `RegDeleteValueW`, `RegOpenKeyExW`, `RegQueryValueExW`, `RegCloseKey` | stub 1721-1729 → `Ok(false)` / `false` | N (B: LaunchAgent / XDG autostart) |
| 314-332 | `WEBVIEW_ARGS`, `webview_args()` | WebView2 Chromium switches | shared; `additional_browser_args` is ignored by WKWebView/WebKitGTK | N (keep shared) |
| 337-352, 1734-1761 | `win_set_window_effect` → `set_backdrop` | DWM `DwmSetWindowAttribute(DWMWA_SYSTEMBACKDROP_TYPE)`, `DwmExtendFrameIntoClientArea`, `MARGINS` | stub 1763-1766 → `false` (the UI keeps a solid background) | N |
| 357-367, 1785-1802 | `win_notify` → `show_toast` | WinRT `ToastNotificationManager`, `XmlDocument`, AUMID | stub 1804-1807 → `false`, then falls back to `request_user_attention` (364) | N (B: `tauri-plugin-notification`) |
| 374-392, 394-432 | `win_pick_folder` → `pick_folder_native` | `window.hwnd()` (383), COM `IFileOpenDialog` + `FOS_PICKFOLDERS` | stub 434-437 → **`Err`** | **P** |
| 441-459, 461-510 | `win_pick_files` → `pick_files_native` | `hwnd()` (450), COM `IFileOpenDialog` multi-select | stub 512-515 → **`Err`** | **P** |
| 527-545, 547-660 | `win_pick_image_or_folder` | `hwnd()` (536), `IFileDialogCustomize` + `#[implement]` `IFileDialogEvents`/`IFileDialogControlEvents` | stub 662-665 → **`Err`** | **P** |
| 734-744 | `left_alt_only_held` | `GetAsyncKeyState(VK_LMENU…)` | stub 746-749 → `false` (lens zoom stays JS-only) | N |
| 787-814 | `find_node` | `cfg!(windows)` (794), `ProgramFiles`/`LOCALAPPDATA` dirs (803-812) | PATH only | **P** (§4.2) |
| 952-976 | `spawn_backend` | `CommandExt::creation_flags(CREATE_NO_WINDOW)` (970-974) | plain spawn, no process group | **P** (§4.5) |
| 979-995 | `kill_backend` | `taskkill /PID … /T /F` + `CREATE_NO_WINDOW` (982-992) | SIGKILL to node only (993); the tree and graceful shutdown are skipped | **P** (§4.5) |
| 998-1023 | `grant_local_microphone` | WebView2 `controller().CoreWebView2()`, `add_PermissionRequested` | stub 1025-1026 no-op | B (WKWebView media-capture delegate / WebKitGTK `permission-request`) |
| 1057-1073 | `data_dir` | `cfg!(windows)` (1061) `%APPDATA%` | `XDG_CONFIG_HOME` or `~/.config` on **both** macOS and Linux | **P, bug** (§4.1) |
| 1100-1123 | `ensure_app_window_style` | `Get/SetWindowLongPtrW`, `WS_EX_APPWINDOW`, `WS_EX_TOOLWINDOW`, `WS_SYSMENU`, `SetWindowPos(SWP_FRAMECHANGED)` | not compiled | N |
| 1130-1152 | `alt_menu_subclass_proc` | `WM_SYSCOMMAND`/`SC_KEYMENU`, `DefSubclassProc`, `RemoveWindowSubclass` | not compiled | N |
| 1154-1190 | `install_alt_menu_guard` | `DwmSetWindowAttribute(DWMWA_USE_IMMERSIVE_DARK_MODE)`, `SetWindowSubclass`, WebView2 `controller().ParentWindow`, `WS_CLIPSIBLINGS\|WS_CLIPCHILDREN` | stub 1192-1193 no-op, **which also skips `set_background_color(DARK_WINDOW_BG)` (1156)** | N (move 1156 to shared, §4.6) |
| 1212-1235 | `register_taskbar_tab` | COM `ITaskbarList::DeleteTab/AddTab` | not compiled | N |
| 1241-1250 | `reannounce_uncloaked` | `ShowWindow(SW_HIDE/SW_SHOWNA)` | not compiled | N |
| 1255-1259 | `ensure_taskbar_presence` (Windows block) | `hwnd()` | `set_skip_taskbar(false)` only (1254) | N |
| 1826-1833 / 1840-1850 | `set_cloak` / `cloaked_state` | `DWMWA_CLOAK` / `DWMWA_CLOAKED` | stubs 1834-1837 / 1851-1854 → `false` / `-1` | N (the reveal falls back to a plain show) |
| 1858-1909 | `capture_preview_png` | WebView2 `CapturePreview` (PNG) + `SHCreateMemStream` `IStream` | stub 1910-1913 → `None` (no jigsaw; also used by `native_browser.rs` via `crate::capture_preview_png`) | N (B: `WKWebView.takeSnapshot` / `webkit_web_view_get_snapshot`) |
| 1947-1953 | `raise_without_activation` | `SetWindowPos(HWND_TOP, SWP_NOACTIVATE)` | stub 1954-1955 | N |
| 1972-2003 | `spawn_splash_mute_hit_watcher` | `GetCursorPos` polling | stub 2004-2005; the splash stays fully click-through (2024), so the mute button can't be clicked | N |
| 2043-2046 | `finish_reveal` Windows block | `hwnd()` → `reannounce_uncloaked` | skipped | N |
| 2084-2088, 2431-2439, 2534-2537, 2558-2564 | handoff hooks in `fail` / `boot` | `handoff::signal`, `wait_pid_exit`, `cleanup_leftovers` | skipped | N |
| 2123-2138 | `show_window_background` (test mode) | `ShowWindow(SW_SHOWNOACTIVATE)`, `SetWindowPos(HWND_BOTTOM)` | stub 2139-2142 → `show()` | N |
| 2270-2319 | `seamless_install` | staged NSIS installer | stub 2320-2323 → `Gate::Continue` (the server only stages Windows installers) | N |
| 2326-2350 | `run_installer_silently` | `/S` + `creation_flags(CREATE_NO_WINDOW)` (2334) | not compiled | N |
| 2352-2402, 2404-2418 | `handoff_to_new_version`, `close_splash_and_exit` | Win32 events and process waits via `handoff.rs` | not compiled | N |
| 2576-2630 | `SINGLE_INSTANCE_MUTEX`, `another_instance_running` | `CreateMutexW` + `GetLastError == ERROR_ALREADY_EXISTS` | stub 2631-2634 → **`false`** (two instances means two backends on one data dir) | **P** (§4.5) |
| 2638-2647 | `release_single_instance` | `CloseHandle` | not compiled | N |
| 2651-2695 | `surface_running_instance` | `FindWindowExW`, `GetWindowThreadProcessId`, `OpenProcess`, `QueryFullProcessImageNameW`, `IsIconic`, `ShowWindow(SW_RESTORE)`, `SetForegroundWindow` | stub 2696-2697 | N (B: comes free with the single-instance plugin) |
| 2705-2716 | `set_app_user_model_id` | `SetCurrentProcessExplicitAppUserModelID` | stub 2715-2716 | N |

Portable as-is: tray (1283+; note that on Linux tray *click* events don't fire, only the menu works), window-state persistence (1526-1648), DragDrop forwarding (2768-2804),
pop-outs (676-714), boot/health/port logic, and `run()` (2718-2881).

### `src-tauri/src/main.rs`

| Lines | Item | Windows API | Non-Windows today | Class |
|---|---|---|---|---|
| 2 | `windows_subsystem = "windows"` | PE subsystem attr | ignored | N |
| 15-40 | `enter_kill_on_close_job` | `CreateJobObjectW`, `SetInformationJobObject(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE \| DIE_ON_UNHANDLED_EXCEPTION)`, `AssignProcessToJobObject`, `GetCurrentProcess` | not compiled | N |
| 92-95 | `--reap-tree` → job | | skipped | N |
| 98-104 / 105-108 | `--exec-hidden-cmd` raw args | `CommandExt::raw_arg` | `cmd.args(rest)` | N |
| 120-125 | relay spawn | `creation_flags(CREATE_NO_WINDOW)` | plain spawn | N (Unix has no console flash; `wrapWithExecHelper` returns early when not `win32`) |

### `src-tauri/src/handoff.rs`

| Lines | Item | Windows API | Class |
|---|---|---|---|
| 180-284 | `mod win`: `HandoffEvents`, `signal`, `wait_child`, `wait_pid_exit`, `allow_foreground` | `CreateEventW`, `OpenEventW`, `SetEvent`, `WaitForMultipleObjects`, `WaitForSingleObject`, `OpenProcess(PROCESS_SYNCHRONIZE)`, `AllowSetForegroundWindow`, `std::os::windows::io::AsRawHandle` | N |
| 286-287 | `pub use win::{…}` | | N |
| 404-412 | test using `cmd.exe` | `#[cfg(windows)]` | N |
| 325-330 | test `aside_name_stays_in_the_same_folder…` uses `r"C:\Apps\…\hivemind-desktop.exe"` | **not gated: fails on Unix** (the whole literal becomes one file name) | **P** (§4.4) |

### `src-tauri/src/centered_resize.rs`

| Lines | Item | Windows API | Class |
|---|---|---|---|
| 58-70 | `ResizeEdge::from_wmsz` | `WMSZ_*` | N |
| 239-247 | `CENTERED_RESIZE_SUBCLASS_ID`, `SubclassState` | | N |
| 249-269 | `monitor_work_area` | `MonitorFromWindow`, `GetMonitorInfoW` | N |
| 271-280 | `physical_min_size` | `GetDpiForWindow` | N |
| 282-339 | `centered_resize_subclass_proc` | `WM_ENTERSIZEMOVE`/`WM_SIZING`/`WM_EXITSIZEMOVE`/`WM_NCDESTROY` subclass, `GetKeyState(VK_SHIFT)`, `DefSubclassProc`, `RemoveWindowSubclass` | N |
| 342-370 | `install_centered_resize` | `hwnd()` (347), `SetWindowSubclass` | N (stub 372-373) |

### `src-tauri/src/audio_branding.rs`

| Lines | Item | Windows API | Class |
|---|---|---|---|
| 85-86 | `pub(crate) use imp::{start, stop}` | | N |
| 93-399 | `mod imp`: Volume Mixer session rename/icon | `IMMDeviceEnumerator`/`IAudioSessionManager2` (`Win32_Media_Audio`), `CoCreateInstance`/`CoInitializeEx(COINIT_MULTITHREADED)`, `CreateToolhelp32Snapshot` (`Diagnostics_ToolHelp`), `OpenProcess`/`GetProcessTimes`, `#[implement]` notification sinks | N (macOS/Linux have no per-app mixer naming API worth matching) |
| 400-510 | `imp::tests` (`cmd`, `powershell` at 406, 480) | Windows-only, inside `imp` | N |

### `src-tauri/src/native_browser.rs`

| Lines | Item | WebView2 / Win32 API | Non-Windows today | Class |
|---|---|---|---|---|
| 853-874 | `ICoreWebView2*` imports, `ActiveDownload`, `ACTIVE_DOWNLOADS` | `ICoreWebView2DownloadOperation`, `ICoreWebView2Deferral` | — | B |
| 877-887 | `with_core` | `PlatformWebview::controller()` (Windows-only in Tauri) | — | B |
| 890-910 | `apply_tracking_level_core` | `ICoreWebView2_13::Profile` → `ICoreWebView2Profile3::SetPreferredTrackingPreventionLevel` | skipped (2548-2549) | B |
| 914-1054 | `attach_security_and_downloads` | sub-frame `NavigationStarting`, **scoped** `AddWebResourceRequestedFilter` for loopback `:{port}` only (940-948), `add_WebResourceRequested` (967), `DownloadStarting` | **missing: no sub-resource loopback isolation, no sub-frame guard, no download gate** | **B (security)** |
| 1056-1166 | `DownloadMeta`, `wire_download_operation` | `BytesReceivedChanged`, `StateChanged` | — | B |
| 1168-1184 | `permission_kind_name` | `COREWEBVIEW2_PERMISSION_KIND` | — | B |
| 1186-1197 | `nav_event` | `CanGoBack/CanGoForward/Source` | — | B |
| 1200-1222 | `call_cdp` | `CallDevToolsProtocolMethod` | — | B |
| 1225-1233 | `quick_still` | CDP `Page.captureScreenshot` | `None` | B |
| 1236-1252 | `guard_popup_webview` | `controller().CoreWebView2()` | no-op | B |
| 1257-1684 | `watch_page` | 13 event handlers (`ContextMenuRequested`, `AcceleratorKeyPressed`, `PermissionRequested`, `WebMessageReceived`, `FaviconChanged`, `IsMutedChanged`, `ContainsFullScreenElementChanged`, …), `ICoreWebView2Environment9`, `GetAsyncKeyState`/`GetKeyState` (1278) | stub 1683-1684 no-op | B |
| 1788-1819 | `raise_resize_borders` | `FindWindowExW("WRY_WEBVIEW" / "TAURI_DRAG_RESIZE_BORDERS")`, `WS_CLIPSIBLINGS\|WS_CLIPCHILDREN`, `SetWindowPos` | stub 1818-1819 | N |
| 1821-1830+ | `apply_lens_scale` | CDP `Emulation.setPageScaleFactor` | — | B |
| 1948-1958 | `notify_moved` | `NotifyParentWindowPositionChanged` | stub 1957-1958 | N |
| 2103-2130 | wake from `TrySuspend` | `ICoreWebView2_3` | skipped | N |
| 2208-2286 | `browser_native_nav` back/forward/stop/devtools/mute/sleep/print | `GoBack/GoForward/Stop`, `OpenDevToolsWindow`, `ICoreWebView2_8::SetIsMuted`, `ICoreWebView2_3::TrySuspend`, `ICoreWebView2_16::ShowPrintUI` | JS `history.*`, `window.stop()`, `window.print()`, hide for sleep; **`devtools`/`mute` fall to `Err("unknown browser action")` (2393)** | N / B |
| 2407+ | `browser_native_download_action` | `ACTIVE_DOWNLOADS` | no-op | B |
| 2537-2549 | `browser_native_configure` tracking level | `apply_tracking_level_core` | ignored | B |
| 2558-2627 | `browser_native_clear_data` | `ICoreWebView2Profile2::ClearBrowsingData*` | `Ok(false)` | B |
| 2636-2649 / 2658-2675 | `save_page` / `view_source` | CDP `Page.captureSnapshot` / `Page.getResourceContent` | `Err("… requires Windows WebView2")` | B |

Portable as-is: URL validation, popup policy, download-name sanitising, autofill JS, menu-message verification, and all pure helpers (lines 1-850, plus 2715+ tests). The tab
lifecycle (`create` 1687+, switch/bounds/close) uses Tauri multi-webview (`Window::add_child`, feature `unstable`), which is supported on macOS and Linux.

### `src-tauri/src/boot_progress.rs`

No platform code. Fully portable.

---

## 3. `Cargo.toml` dependency gating plan

Current state (`src-tauri/Cargo.toml`):

| Line | Crate | Placement today | Plan |
|---:|---|---|---|
| 18 | `tauri-build` 2 | build-deps (shared) | keep |
| 21 | `tauri` 2 (`tray-icon`, `unstable`) | shared | keep. For §4.6, add the `macos-private-api` feature **together with** `"macOSPrivateApi": true` in `tauri.conf.json` (tauri-build rejects a mismatch). It has no effect on Windows. |
| 22-23 | `serde`, `serde_json` | shared | keep |
| 24 | `getrandom` 0.3 | shared | keep (token on every OS) |
| 25 | `sha2` 0.11 | shared | keep shared: only the Windows handoff calls it, but its unit tests run everywhere, so it isn't worth a gate |
| 27-30 | `webview2-com` 0.39, `windows-core` 0.62, `windows` 0.62 (22 features) | `[target.'cfg(windows)'.dependencies]` | **already correctly gated; no move needed.** `windows-core` has no direct `use`, but it must stay because `#[implement]` expands to `::windows_core` paths. |

Additions:

| Phase | Section | Crate | Purpose |
|---|---|---|---|
| Preview | `[target.'cfg(unix)'.dependencies]` | `libc = "0.2"` (already a transitive dep) | `kill(-pgid, SIGTERM/SIGKILL)` for the backend process group (§4.5) |
| Preview | `[target.'cfg(not(windows))'.dependencies]` | `rfd` (on Linux enable the `gtk3` backend so it reuses the GTK that WebKitGTK already loads), **or** `tauri-plugin-dialog` 2 shared | native folder/file pickers (§4.3) |
| Preview | none | std `File::try_lock` (Rust ≥ 1.89) | single-instance lock file, so no new crate (§4.5) |
| Parity | shared | `tauri-plugin-single-instance` 2 | surface the running window on a second launch (replaces the 2696-2697 no-op) |
| Parity | shared | `tauri-plugin-notification` 2, `tauri-plugin-autostart` 2 | toasts; LaunchAgent / XDG autostart |
| Parity | `[target.'cfg(target_os = "macos")'.dependencies]` | `objc2-web-kit`, `objc2-app-kit` | WKWebView navigation/download/UI delegates, `takeSnapshot`, `NSOpenPanel` files+folders |
| Parity | `[target.'cfg(target_os = "linux")'.dependencies]` | `webkit2gtk` (matching wry's version) | `decide-policy`, `permission-request`, `download-started`, snapshots |
| Parity | shared (optional) | `keyring` | Rust-side Keychain / Secret Service bridge, if the vault moves out of Node (§4.7) |

CI dependency drift: `ci.yml` installs `libappindicator3-dev`, but `release.yml` (and Tauri 2's prerequisites) use
`libayatana-appindicator3-dev`. Align `ci.yml` to the ayatana package and add `libgtk-3-dev`, so the check job resolves the same
system libraries the release job links against.

---

## 4. `cfg` shim plan

### Must work for the v2.0 Preview

**4.1 Data dir (bug).** `lib.rs:1061-1072` sends macOS to `~/.config/HivemindDesktop`, but the Node server (`server/state_store.mjs:427`)
uses `~/Library/Application Support/HivemindDesktop`. As a result `state.json` (hardware acceleration, close-to-tray), `window_state.json` and the
browser profile are read from the wrong folder. Fix inside `data_dir()`:

```rust
if cfg!(target_os = "macos") {
    let home = std::env::var_os("HOME")?;
    return Some(Path::new(&home).join("Library").join("Application Support").join("HivemindDesktop"));
}
```

**4.2 Node discovery.** Apps launched from Finder or a desktop file get a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), so `find_node`
(787-814) fails. Add a `#[cfg(not(windows))]` fallback list after the PATH scan (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`,
`~/.volta/bin`, newest `~/.nvm/versions/node/*/bin`). As a last resort, use `$SHELL -lc 'command -v node'` with a timeout. The Windows block
(803-812) moves under `#[cfg(windows)]`.

**4.3 Native dialogs.** Replace the three `Err` stubs (434-437, 512-515, 662-665) with `#[cfg(not(windows))]` implementations
running on `spawn_blocking`: folder (`pick_folder`), multi-file (`pick_files`), and image-or-folder. The last one is a single
`NSOpenPanel` with `canChooseFiles` + `canChooseDirectories` on macOS. For the Preview on Linux it can be a file dialog with image filters plus a
"choose folder instead" second call. Keep the `owner` parameter but ignore it (dialogs parent to the key window).

**4.4 Test portability.** Make `handoff.rs:325-330` build its path with `Path::new("Apps").join("hivemind-desktop.exe")` (or gate it
`#[cfg(windows)]`). Without this, `cargo test` fails on macOS and Linux. This is the only Unix-breaking test found. The other `C:\…` literals
(`audio_branding.rs:521`, `main.rs:152`, `lib.rs:3093`) are compared as opaque strings and pass.

**4.5 Hidden spawn, kill, single instance, shutdown.**
- `spawn_backend` (952-976): add
  `#[cfg(unix)] { use std::os::unix::process::CommandExt; cmd.process_group(0); }`.
- `kill_backend` (979-995): add a `#[cfg(unix)]` block that sends `SIGTERM` to `-pid`, so the server's `shutdown()` handler flushes state and kills its
  workers. Wait up to about 3 s, then `SIGKILL` `-pid`, then the existing `child.kill()`/`wait()`. The Windows `taskkill` block is unchanged.
- `another_instance_running` (2631-2634): replace `false` with an exclusive `File::try_lock` on
  `<data_dir>/instance<mutex_name_for suffix>.lock`. Reuse `mutex_name_for` (2588) so data-dir overrides keep coexisting. Then drop
  `#[cfg_attr(not(windows), allow(dead_code))]` at 2587 and 2603. Keep the `File` alive in a `OnceLock` (it plays the role of `SINGLE_INSTANCE_HANDLE`).
- Restart/update: the `Gate::Continue` stub (2320-2323) stays. The Preview has no in-place updater.

**4.6 Window boot, splash and reveal.**
- `tauri.conf.json` splash is `transparent: true` and full-monitor (`fit_splash_to_monitor`, 2011-2028). Without
  `macOSPrivateApi` it renders as an **opaque, screen-sized, always-on-top window** on macOS. Either enable
  `macos-private-api` (§3), or in a `#[cfg(target_os = "macos")]` branch of `fit_splash_to_monitor` size the splash to the hive only
  (about 494 px, centred) and skip click-through. The splash is a temporary window, so this doesn't break the "no `transparent: true` on permanent GPU windows" rule.
- Move `win.set_background_color(Some(DARK_WINDOW_BG))` (1156) out of the Windows-only `install_alt_menu_guard` into shared
  code (for example the start of `restore_resize_borders`). Otherwise macOS and Linux show a white first frame on `main` and pop-outs.
- On non-Windows, `spawn_splash_mute_hit_watcher` (2004-2005) is a no-op while the splash stays click-through (2024). For the Preview,
  skip `set_ignore_cursor_events(true)` on non-Windows, or accept that mute can't be clicked.
- The reveal already degrades correctly: `set_cloak` returns `false`, so `jigsaw = false` (2542) and `finish_reveal` runs immediately (2544) after the
  paint signal. No change is needed.

### Safe no-op stubs (keep as they are)

Taskbar and Alt+Tab (`ensure_app_window_style`, `register_taskbar_tab`, `reannounce_uncloaked`, `set_app_user_model_id`), DWM cloak and backdrop,
toast (falls back to `request_user_attention`), autostart, Alt-menu subclass, centered Shift-resize, Volume Mixer branding,
`CREATE_NO_WINDOW` and the Job Object relay, `raise_resize_borders`, `notify_moved`, `left_alt_only_held`, seamless installer handoff.
Optionally add `#![cfg_attr(not(windows), allow(dead_code))]` to `handoff.rs`, `centered_resize.rs` and `audio_branding.rs` so the 60
macOS/Linux warnings don't bury real ones.

### Needs a platform backend (post-Preview parity)

**4.7 Multi-tab native browser.** On macOS and Linux, tabs open but `watch_page` and `attach_security_and_downloads` are no-ops, so
**sub-resource isolation of the app's own loopback port, the sub-frame guard, the permission policy and the download gate are all missing**.
Top-level `on_navigation` still validates. **For the Preview, gate `browser_native_open` (2019) with `#[cfg(not(windows))]` → `Err("built-in
browser is not yet available on this platform")`.** Ship it once one of these exists:
- macOS: a `WKNavigationDelegate` (`decidePolicyForNavigationAction`, which also covers sub-frames), a `WKContentRuleList` that blocks
  `127.0.0.1:{port}` / `localhost:{port}` sub-resources, `WKDownloadDelegate`, `WKUIDelegate` media-capture permissions,
  `takeSnapshot` (for `capture_preview_png` / `quick_still`).
- Linux: WebKitGTK `decide-policy`, a `WebKitUserContentFilter` for the same loopback block, `download-started`, `permission-request`,
  `webkit_web_view_get_snapshot`.
- The CDP-only features (`save_page`, `view_source`, `apply_lens_scale`, tracking level, `clear_data`) can be mapped to the
  `WKWebsiteDataStore`/`WebKitWebsiteDataManager` and JS equivalents, or stay disabled.

**4.8 Keychain / libsecret vault bridge.** Rust makes **no** DPAPI or Credential Manager calls. Vault and key encryption live in Node
(`server/keystore.mjs`: DPAPI via hidden PowerShell on Windows, AES-256-GCM + a 0600 key file on POSIX). The Preview works with the POSIX fallback.
For parity, wrap the master key with the macOS Keychain or Secret Service. That can be done either in Node or through a new Rust command using `keyring` behind
`#[cfg(not(windows))]`. No change to the Windows DPAPI path.

**4.9 Microphone permission.** `grant_local_microphone` (998-1023) has no non-Windows equivalent. Voice also needs
`NSMicrophoneUsageDescription` in the macOS `Info.plist` and a WebKitGTK `permission-request` handler limited to `is_local_origin`.

---

## 5. Verification checklist

Run after each portability change:

```bash
# Windows (required, unchanged)
node --test tests/v131_gpu_design_rules.test.mjs
cargo test --manifest-path src-tauri/Cargo.toml

# macOS (Apple Silicon runner; Intel via a second target)
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
rustup target add x86_64-apple-darwin
cargo check --manifest-path src-tauri/Cargo.toml --all-targets --target x86_64-apple-darwin
cargo test  --manifest-path src-tauri/Cargo.toml          # after §4.4

# Linux (ubuntu-latest + libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev)
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test  --manifest-path src-tauri/Cargo.toml
```

CI changes to `.github/workflows/ci.yml`:
- Switch the non-Windows step to `cargo check --all-targets`, and add `cargo test` once §4.4 lands.
- Remove `continue-on-error` from the Preview step at Phase 7, as its comment already plans.
- `release.yml` already builds `aarch64-apple-darwin`, `x86_64-apple-darwin` and `x86_64-unknown-linux-gnu` with `continue-on-error`. Keep that until the
  §4 Preview items are verified on real hardware.

Local pre-check from a Windows machine (optional): `rustup target add aarch64-apple-darwin`, then `cargo check --target
aarch64-apple-darwin --all-targets` with a separate `CARGO_TARGET_DIR`. The only blocker is `objc2-exception-helper`'s C build script.
`CC_aarch64_apple_darwin`/`AR_aarch64_apple_darwin` must point at a C toolchain, or at a stub that writes empty outputs, which is enough because
`check` never links. Linux can't be checked this way (`pkg-config` system deps).

Hard constraints for every new shim (enforced by `tests/v131_gpu_design_rules.test.mjs` and `docs/DESIGN_RULES.md`):
- Never add `WS_POPUP`, `CS_DROPSHADOW`, `SetWindowRgn`, `WM_NCACTIVATE`/`WM_NCPAINT` handling, or a separate OS overlay surface on any OS.
  Popups and menus draw inside the single host webview.
- Never add a global `*` `AddWebResourceRequestedFilter`. Keep the per-port loopback patterns (`native_browser.rs:940-948`). Any
  macOS/Linux content-rule equivalent must be scoped the same way.
- Every window and tab keeps `additional_browser_args(webview_args())` (lib.rs 697, 1924, 2105, 2491; native_browser.rs 1703,
  1722), even though it's ignored off Windows, so the Windows config never diverges.
- No new `transparent: true` on permanent GPU windows. Keep `hardwareAcceleration` default-on.
- Every `windows::`, `webview2_com::`, `.hwnd()`, `.controller()` or `std::os::windows` reference stays inside a `#[cfg(windows)]` item.
  Check with `cargo check` on a non-Windows target; a Windows build alone won't catch a leak.

---

## 6. Windows-only touchpoints per file

- **`lib.rs`**: 41 `#[cfg(windows)]` gates (22 with stubs) + 2 `cfg!(windows)` + 2 `cfg_attr(not(windows))`. Covers registry autostart, DWM
  (backdrop, cloak, dark mode), WinRT toast, 3 COM file dialogs, `GetAsyncKeyState`/`GetCursorPos`, 2 `CREATE_NO_WINDOW` spawns + `taskkill`,
  WebView2 permission and `CapturePreview`, window-style/subclass/`ITaskbarList`, a named mutex + `FindWindowExW` surfacing, AUMID, and the NSIS handoff.
  **5 Preview blockers:** data dir, Node discovery, pickers, process-group kill, single instance (+ splash and background fixes).
- **`native_browser.rs`**: 30 gates / 14 stubs. Covers about 25 WebView2 interfaces/handlers, CDP, `FindWindowExW` child styling, and key state.
  **Preview: disable on Mac/Linux; parity needs a WKWebView/WebKitGTK backend.**
- **`centered_resize.rs`**: 7 gates / 1 stub (window subclass, monitor info, DPI). Safe no-op.
- **`main.rs`**: 4 gates / 1 stub + the `windows_subsystem` attr (Job Object, `raw_arg`, `CREATE_NO_WINDOW`). Safe no-op.
- **`handoff.rs`**: 3 gates (Win32 events, process waits, foreground). Safe no-op; **1 test must be made path-portable.**
- **`audio_branding.rs`**: 2 gates / 2 stubs around one ~300-line Core Audio + ToolHelp module. Safe no-op.
- **`boot_progress.rs`**: 0. Fully portable.
