//! Hivemind Desktop - frameless Tauri 2 shell around the local Node server.
//!
//! Owns: start-up and exit, every app window and its remembered place, the tray, native pickers and toasts, the child server.
//! Does NOT own: Browser pages (native_browser.rs), mixer names (audio_branding.rs), any feature (server/ and web/).
//! Data flow: run -> setup -> boot thread -> server -> update check -> cloaked main window -> reveal. UI -> command -> Win32.
//! Partners: boot_progress.rs (steps of the bar), handoff.rs (old to new version), centered_resize.rs, splash.js, reveal.js, app.js.
//! Rules: GPU-00 to GPU-05, STU-01, STU-02, STU-04, SET-01, SET-02, SET-04, DAT-02, BG-04, MNU-01.
//!
//! Boot sequence (background thread, the transparent splash stays responsive meanwhile):
//!  1. generate a random 32-byte (64 hex chars) per-launch access token;
//!  2. find node.exe + the sibling / bundled `server/index.mjs`, pick port 4789 (or a free fallback port);
//!  3. spawn the server hidden (CREATE_NO_WINDOW) with PORT, HIVEMIND_ACCESS_TOKEN and HIVEMIND_PARENT_PID;
//!  4. poll GET /api/health until it answers (clean error on the splash if Node is missing or the server dies);
//!  5. create the hidden `main` window (no artificial splash hold) at
//!     http://127.0.0.1:<port>/#token=<token>, show it once loaded;
//!  6. v1.2.9 transparent honeycomb jigsaw handoff: `main` is shown DWM-cloaked (DWMWA_CLOAK) so WebView2 paints the
//!     real live DOM invisibly; web/app.js reports `main_painted` after its first real render; WebView2 CapturePreview
//!     grabs the window 1:1 as an in-memory PNG; a temporary transparent, borderless, shadowless `reveal` window
//!     (web/reveal.html) opens at the exact same client bounds behind the topmost splash and assembles that PNG as
//!     flying hexagonal pieces over the desktop; on `reveal_done` `main` is uncloaked underneath (zero jump) and the
//!     reveal window is destroyed 40 ms later. The splash fades (SPLASH_FADE) with no extra linger, closes,
//!     and `main` takes the focus. Any failure (no cloak, reduced motion, capture error / timeout, no reveal_done)
//!     uncloaks `main` at once - it can never stay invisible. `main` itself is never transparent (native Aero Snap,
//!     shadow, resizing, Mica).
//!
//! On exit the whole Node process tree is killed (taskkill /T /F), so no orphan survives the app.
//!
//! v1.3.30: honest 5-step splash bar (boot_progress.rs) and the seamless single-splash update handoff (handoff.rs):
//! a launch that installs an update keeps ONE splash on screen from Launch to the new version's reveal.
//!
//! v1.2.3 shell extras: system tray (left-click shows, right-click Show / Hide + Exit; HIVEMIND_NO_TRAY=1 disables it),
//! close-to-tray for the main window (`closeToTray` in shell-settings.json, live toggle via `win_set_close_to_tray`),
//! Start with Windows (HKCU Run value "HivemindDesktop"), per-window bounds in `<data dir>/window_state.json`
//! (validated against the connected monitors), Mica / Acrylic backdrops (DWM) and native toast notifications.

mod audio_branding;
mod boot_progress;
mod centered_resize;
mod handoff;
mod native_browser;

use boot_progress::{BootPath, BootStep};

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{mpsc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const PREFERRED_PORT: u16 = 4789;
const HEALTH_TIMEOUT: Duration = Duration::from_secs(45);
/// Splash fade-out before the window is closed.
const SPLASH_FADE: Duration = Duration::from_millis(240);
/// Marks the boot-created main window: app.js reports `main_painted` after its first real render (pop-outs never do).
const REVEAL_INIT_JS: &str = "window.__HMD_REVEAL__ = 1;";
/// v1.3.36 jigsaw: longest wait for app.js `main_painted` (app.js sends it after at most 14 s itself).
const PAINT_TIMEOUT: Duration = Duration::from_millis(15000);
/// Longest wait for WebView2 CapturePreview to deliver the PNG.
const CAPTURE_TIMEOUT: Duration = Duration::from_millis(2500);
/// After uncloaking `main` under the finished jigsaw: let DWM present it before the reveal window goes away.
const REVEAL_UNCLOAK_SETTLE: Duration = Duration::from_millis(40);
/// Hard failsafe: `main` is uncloaked at the latest this long after the reveal window was opened.
const REVEAL_FAILSAFE: Duration = Duration::from_millis(4500);
/// v1.3.30 seamless handoff: longest silent install before the splash gives up on it.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);
/// v1.3.30: longest wait for the new version's ready signal (its own boot allows up to 45 s for Node + 10 s page load +
/// 6 s first paint). On timeout the old splash steps aside; the new version still opens its window by itself.
const HANDOFF_READY_TIMEOUT: Duration = Duration::from_secs(90);
/// v1.3.30: how long the new version waits for the old splash process to be gone before taking the focus.
const HANDOFF_OLD_EXIT_TIMEOUT: Duration = Duration::from_secs(5);
/// One bounded wait slice: the splash bar is refreshed between slices (the waits themselves are event-driven).
const WAIT_SLICE: Duration = Duration::from_millis(200);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ==== Shared state — what the splash shows and what the shell remembers ====
/// What the splash shows; polled by splash.js through the `splash_status` command.
#[derive(Clone, Serialize, Default)]
struct SplashStatus {
    text: String,
    progress: f32,
    /// v1.3.30 honest steps: "2/5" (0 = no step label).
    step: u8,
    steps: u8,
    ready: bool,
    fade: bool,
    error: Option<String>,
}

#[derive(Default)]
struct Shell {
    status: Mutex<SplashStatus>,
    backend: Mutex<Option<Child>>,
    /// (port, per-launch token) of the running local server; pop-out windows reuse both.
    endpoint: Mutex<Option<(u16, String)>>,
    /// Closing the main window hides it to the tray instead of quitting (only while the tray icon exists).
    close_to_tray: AtomicBool,
    /// True once the tray icon was built successfully.
    tray_ok: AtomicBool,
    /// v1.2.24: true while Queen Bee or any worker bee is actively running (drives live blue-white tray sparks).
    tray_busy: AtomicBool,
    /// v1.2.24: true once the one-time "minimized to tray while bees are running" heads-up has been shown.
    tray_hide_notified: AtomicBool,
    /// Stops the tray spark thread cleanly on app exit.
    tray_spark_stop: AtomicBool,
    /// Wakes the tray spark thread immediately on busy/idle or exit transitions (0 % CPU while idle).
    tray_spark_cv: (Mutex<bool>, Condvar),
    /// Last known normal bounds of `main` / `popout-*` windows (persisted to window_state.json).
    window_states: Mutex<HashMap<String, WinState>>,
    /// v1.2.9 jigsaw: one-shot `main_painted` signal (true = motion allowed).
    painted: Mutex<Option<mpsc::Sender<bool>>>,
    /// The in-memory 1:1 CapturePreview PNG of `main`; handed to the reveal window once, then dropped (never on disk).
    reveal_frame: Mutex<Option<Vec<u8>>>,
    /// True once `main` was uncloaked (finish_reveal is idempotent).
    revealed: AtomicBool,
    /// v1.2.26 audit R4: set first thing on RunEvent::Exit. The boot thread checks it right after it stored the spawned
    /// Node child (and on every health poll), so an exit that raced the spawn never leaves an orphan backend behind.
    exiting: AtomicBool,
}

/// One entry of window_state.json: physical outer position + physical inner size of the normal (un-maximized) window.
#[derive(Clone, Copy, Serialize, Deserialize, Default, Debug, PartialEq)]
struct WinState {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default)]
    maximized: bool,
}

impl Shell {
    /// v1.3.30: one real boot step on the honest bar (boot_progress.rs). The bar only ever moves forward.
    fn step(&self, step: BootStep, path: BootPath, sub: f32, text: &str) {
        let v = boot_progress::view(step, path, sub);
        if let Ok(mut s) = self.status.lock() {
            s.text = text.to_string();
            s.step = v.step;
            s.steps = v.steps;
            s.progress = s.progress.max(v.progress).clamp(0.0, 1.0);
        }
    }
    fn update(&self, f: impl FnOnce(&mut SplashStatus)) {
        if let Ok(mut s) = self.status.lock() {
            f(&mut s);
        }
    }
}

// ==== Commands — status, window buttons, tray state and start with Windows ====

#[tauri::command]
fn splash_status(shell: tauri::State<'_, Shell>) -> SplashStatus {
    shell.status.lock().map(|s| s.clone()).unwrap_or_default()
}

/// v1.2.9: app.js (boot-created `main` only) has painted its first real render; `motion` = no reduced motion.
#[tauri::command]
fn main_painted(window: tauri::Window, shell: tauri::State<'_, Shell>, motion: Option<bool>, reason: Option<String>) {
    if window.label() != "main" {
        return;
    }
    reveal_trace(&format!("main_painted reason={}", reason.as_deref().unwrap_or("?").chars().take(24).collect::<String>()));
    if let Some(tx) = shell.painted.lock().ok().and_then(|mut g| g.take()) {
        let _ = tx.send(motion.unwrap_or(true));
    }
}

/// v1.2.9: the reveal window fetches the captured PNG exactly once (raw bytes); the memory is released right away.
#[tauri::command]
fn reveal_frame_data(window: tauri::Window, shell: tauri::State<'_, Shell>) -> Result<tauri::ipc::Response, String> {
    if window.label() != "reveal" {
        return Err("reveal window only".into());
    }
    let bytes = shell.reveal_frame.lock().ok().and_then(|mut g| g.take()).ok_or_else(|| "no frame".to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// v1.2.9: every jigsaw piece has landed (or reveal.js gave up): uncloak `main` underneath, then drop the reveal window.
#[tauri::command]
fn reveal_done(app: AppHandle, window: tauri::Window, info: Option<serde_json::Value>) {
    if window.label() != "reveal" {
        return;
    }
    reveal_trace(&format!("reveal_done {}", info.map(|v| v.to_string()).unwrap_or_default()));
    std::thread::spawn(move || finish_reveal(&app));
}

#[tauri::command]
fn win_minimize(window: tauri::Window) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn win_toggle_maximize(window: tauri::Window) -> Result<(), String> {
    let max = window.is_maximized().map_err(|e| e.to_string())?;
    if max { window.unmaximize() } else { window.maximize() }.map_err(|e| e.to_string())
}

/// Closing the `main` window quits the whole app (backend process tree killed first, then a clean exit, so no
/// pop-out or hidden window can keep the process alive) - unless close-to-tray is active, then main is only hidden
/// (pop-outs stay as they are). Closing a pop-out window closes ONLY that window.
#[tauri::command]
fn win_close(app: AppHandle, window: tauri::Window) -> Result<(), String> {
    if window.label() == "main" && close_to_tray_active(&app) {
        save_window_states(&app);
        notify_minimized_with_active_bees(&app);
        return window.hide().map_err(|e| e.to_string());
    }
    if window.label() == "main" {
        kill_backend(&app);
        let _ = window.close();
        app.exit(0);
        return Ok(());
    }
    window.close().map_err(|e| e.to_string())
}

/// v1.2.24: if the user clicks × while bees are running and close-to-tray hides the window instead of exiting,
/// show a clear heads-up toast so they know work is still running in the tray (right-click tray -> Stop All & Exit).
fn notify_minimized_with_active_bees(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if !shell.tray_busy.load(Ordering::SeqCst) {
        return;
    }
    if shell.tray_hide_notified.load(Ordering::SeqCst) {
        return;
    }
    // v1.2.26 audit: only consume the one-per-busy-session flag when the toast was actually shown. Before, a failed toast
    // (Focus Assist / unregistered AppUserModelID) used the flag up and its fallback flashed the taskbar button of the
    // window that had just been hidden (no button) - so the user never got any heads-up, then or later.
    let title = clean_text("Hivemind Desktop minimized to tray", 64);
    let body = clean_text(
        "Bees are still running. Right-click the tray icon and choose Stop All & Exit to halt everything.",
        240,
    );
    if show_toast(&app.config().identifier, &title, &body) {
        shell.tray_hide_notified.store(true, Ordering::SeqCst);
    } else if let Some(tray) = app.tray_by_id("hivemind-tray") {
        let _ = tray.set_tooltip(Some("Hivemind Desktop — minimized, bees still running (right-click: Stop All & Exit)"));
    }
}

/// True exit from any window (tray-independent): backend process tree killed, then exit code 0.
#[tauri::command]
fn win_quit(app: AppHandle) {
    save_window_states(&app);
    kill_backend(&app);
    app.exit(0);
}

/// Live close-to-tray toggle (Settings). Returns the effective value: always false when there is no tray icon.
#[tauri::command]
fn win_set_close_to_tray(app: AppHandle, enabled: bool) -> bool {
    let shell = app.state::<Shell>();
    let effective = enabled && shell.tray_ok.load(Ordering::SeqCst);
    shell.close_to_tray.store(effective, Ordering::SeqCst);
    effective
}

/// v1.2.24: toggle the live electric-spark tray icon animation while the hive is actively running.
#[tauri::command]
fn win_set_tray_busy(app: AppHandle, busy: bool, detail: Option<String>) -> bool {
    let shell = app.state::<Shell>();
    if !shell.tray_ok.load(Ordering::SeqCst) {
        return false;
    }
    let was_busy = shell.tray_busy.swap(busy, Ordering::SeqCst);
    if was_busy && !busy {
        // v1.2.26 audit: a new busy session gets its own "still running in the tray" heads-up
        shell.tray_hide_notified.store(false, Ordering::SeqCst);
    }
    if let Some(tray) = app.tray_by_id("hivemind-tray") {
        let tip = if busy {
            match detail.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(d) => format!("Hivemind Desktop — {}", d.chars().take(80).collect::<String>()),
                None => "Hivemind Desktop — Hive buzzing".to_string(),
            }
        } else {
            "Hivemind Desktop".to_string()
        };
        let _ = tray.set_tooltip(Some(&tip));
    }
    // v1.2.26 audit: only wake the spark thread on a real idle <-> busy change. A bee-count tooltip update ("2 bees" ->
    // "3 bees") used to cut the current frame / rest short, making the icon flicker faster than designed.
    if was_busy != busy {
        if let Ok(mut flag) = shell.tray_spark_cv.0.lock() {
            *flag = busy;
            shell.tray_spark_cv.1.notify_all();
        }
    }
    busy
}

/// Start with Windows: HKCU\Software\Microsoft\Windows\CurrentVersion\Run value "HivemindDesktop" = "<exe path>".
#[tauri::command]
fn win_set_start_with_windows(enabled: bool) -> Result<bool, String> {
    autostart::set(enabled)
}

#[tauri::command]
fn win_get_start_with_windows() -> bool {
    autostart::get()
}

// ==== Browser arguments — one set for every window and tab (GPU-04, SET-01, SET-02) ====
const DARK_WINDOW_BG: tauri::window::Color = tauri::window::Color(13, 15, 19, 255);
/// Default WebView2 switches (clean wry defaults + full hardware GPU acceleration).
pub(crate) const WEBVIEW_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
/// Software-composited WebView2 switches used only when `settings.hardwareAcceleration` is explicitly `false`.
const WEBVIEW_ARGS_NO_GPU: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-gpu-compositing";

/// Startup value of `hardwareAcceleration` (see `startup_settings`; default true).
fn initial_hardware_acceleration() -> bool {
    hardware_acceleration_in(data_dir())
}

fn hardware_acceleration_in(dir: Option<PathBuf>) -> bool {
    dir.and_then(|d| startup_settings(&d, "hardwareAcceleration"))
        .and_then(|v| v.get("settings")?.get("hardwareAcceleration")?.as_bool())
        .unwrap_or(true)
}

// WebView2 refuses a second set of arguments for a data folder that is in use, so no window makes up its own list.
/// Process-wide WebView2 args (cached once on first call so splash, main, reveal, popouts, and browser tabs always match).
pub(crate) fn webview_args() -> &'static str {
    static CACHED: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    CACHED.get_or_init(|| if initial_hardware_acceleration() { WEBVIEW_ARGS } else { WEBVIEW_ARGS_NO_GPU })
}

// ==== Commands — window effect, toast and the native pickers ====
/// Window backdrop: "none" | "mica" | "acrylic" (DWMWA_SYSTEMBACKDROP_TYPE, Windows 11 22H2+). Ok(false) when the
/// OS does not support it (Windows 10 / older builds) - never an error for a valid effect name.
#[tauri::command]
fn win_set_window_effect(webview: tauri::Webview, effect: String) -> Result<bool, String> {
    let kind = match effect.as_str() {
        "none" => 1,    // DWMSBT_NONE
        "mica" => 2,    // DWMSBT_MAINWINDOW
        "acrylic" => 3, // DWMSBT_TRANSIENTWINDOW
        _ => return Err("unknown window effect (expected none, mica or acrylic)".into()),
    };
    let window = webview.window();
    let applied = set_backdrop(&window, kind);
    if applied {
        let color = if kind == 1 { Some(DARK_WINDOW_BG) } else { Some(tauri::window::Color(0, 0, 0, 0)) };
        let _ = window.set_background_color(color);
        let _ = webview.set_background_color(color);
    }
    Ok(applied)
}

/// Native notification (Windows toast, AUMID = app identifier). Falls back to flashing the taskbar button and
/// returns Ok(false) when the toast cannot be shown.
#[tauri::command]
fn win_notify(app: AppHandle, title: String, body: String) -> Result<bool, String> {
    let title = clean_text(&title, 64);
    let body = clean_text(&body, 240);
    if show_toast(&app.config().identifier, &title, &body) {
        return Ok(true);
    }
    if let Some(main) = app.get_window("main") {
        let _ = main.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    Ok(false)
}

/// v1.2.4 native folder picker for the Add project modal: Win32 IFileOpenDialog with
/// FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST, owned by the calling window (so it can never hide
/// behind the app). Pure Win32 COM - no extra crate, no PowerShell, no child process. Ok(None) = cancelled.
/// Async + spawn_blocking: the modal dialog runs its own message loop on a dedicated STA thread, never the UI thread.
#[tauri::command]
async fn win_pick_folder(window: tauri::Window, title: Option<String>) -> Result<Option<String>, String> {
    let title: String = title
        .as_deref()
        .unwrap_or("Select project folder")
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(80)
        .collect();
    #[cfg(windows)]
    let owner = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let owner = {
        let _ = &window;
        0isize
    };
    tauri::async_runtime::spawn_blocking(move || pick_folder_native(owner, &title))
        .await
        .map_err(|e| format!("folder picker failed: {e}"))?
}

#[cfg(windows)]
fn pick_folder_native(owner: isize, title: &str) -> Result<Option<String>, String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };
    // SAFETY: COM is initialized (and balanced) on this dedicated blocking thread; every interface pointer is an
    // owned windows-rs smart pointer; the PWSTR from GetDisplayName is copied, then freed with CoTaskMemFree.
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let result = (|| -> Result<Option<String>, String> {
            let dlg: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).map_err(|e| e.message())?;
            let opts = dlg.GetOptions().map_err(|e| e.message())?;
            dlg.SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST).map_err(|e| e.message())?;
            let _ = dlg.SetTitle(&HSTRING::from(title));
            let parent = if owner != 0 { Some(HWND(owner as *mut core::ffi::c_void)) } else { None };
            if let Err(e) = dlg.Show(parent) {
                if e.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(e.message());
            }
            let item = dlg.GetResult().map_err(|e| e.message())?;
            let raw = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(|e| e.message())?;
            let path = raw.to_string().map_err(|e| e.to_string());
            CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
            path.map(Some)
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
fn pick_folder_native(_owner: isize, title: &str) -> Result<Option<String>, String> {
    unix_dialogs::pick_folder(title)
}

/// v1.3.17: native multi-file picker returning exact local disk paths (zero upload, no size limit).
#[tauri::command]
async fn win_pick_files(window: tauri::Window, title: Option<String>) -> Result<Vec<String>, String> {
    let title: String = title
        .as_deref()
        .unwrap_or("Attach files")
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(80)
        .collect();
    #[cfg(windows)]
    let owner = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let owner = {
        let _ = &window;
        0isize
    };
    tauri::async_runtime::spawn_blocking(move || pick_files_native(owner, &title))
        .await
        .map_err(|e| format!("file picker failed: {e}"))?
}

#[cfg(windows)]
fn pick_files_native(owner: isize, title: &str) -> Result<Vec<String>, String> {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
        FOS_PATHMUSTEXIST, SIGDN_FILESYSPATH,
    };
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let result = (|| -> Result<Vec<String>, String> {
            let dlg: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).map_err(|e| e.message())?;
            let opts = dlg.GetOptions().map_err(|e| e.message())?;
            dlg.SetOptions(opts | FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
                .map_err(|e| e.message())?;
            let _ = dlg.SetTitle(&HSTRING::from(title));
            let parent = if owner != 0 { Some(HWND(owner as *mut core::ffi::c_void)) } else { None };
            if let Err(e) = dlg.Show(parent) {
                if e.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(Vec::new());
                }
                return Err(e.message());
            }
            let items = dlg.GetResults().map_err(|e| e.message())?;
            let count = items.GetCount().map_err(|e| e.message())?;
            let mut out = Vec::with_capacity(count.min(12) as usize);
            for i in 0..count.min(12) {
                if let Ok(item) = items.GetItemAt(i) {
                    if let Ok(raw) = item.GetDisplayName(SIGDN_FILESYSPATH) {
                        if let Ok(p) = raw.to_string() {
                            if !p.is_empty() {
                                out.push(p);
                            }
                        }
                        CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
                    }
                }
            }
            Ok(out)
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

#[cfg(not(windows))]
fn pick_files_native(_owner: isize, title: &str) -> Result<Vec<String>, String> {
    unix_dialogs::pick_files(title)
}

/// v1.3.19: single native Windows Explorer dialog with an inline "Use this folder" button.
/// Picking an image + Open returns { kind: "file", path }; clicking "Use this folder" returns { kind: "folder", path }
/// (selected subfolder if highlighted, else the currently open folder). Zero extra popup before Explorer opens.
#[derive(Serialize)]
struct PickedMedia {
    kind: &'static str,
    path: String,
}

#[tauri::command]
async fn win_pick_image_or_folder(window: tauri::Window, title: Option<String>) -> Result<Option<PickedMedia>, String> {
    let title: String = title
        .as_deref()
        .unwrap_or("Select image or folder")
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(80)
        .collect();
    #[cfg(windows)]
    let owner = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let owner = {
        let _ = &window;
        0isize
    };
    tauri::async_runtime::spawn_blocking(move || pick_image_or_folder_native(owner, &title))
        .await
        .map_err(|e| format!("image/folder picker failed: {e}"))?
}

#[cfg(windows)]
fn pick_image_or_folder_native(owner: isize, title: &str) -> Result<Option<PickedMedia>, String> {
    use std::sync::Arc;
    use windows::core::{implement, w, BOOL, HSTRING, Interface, Ref, Result as WinResult};
    use windows::Win32::Foundation::{E_NOTIMPL, ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileDialog, IFileDialogControlEvents, IFileDialogControlEvents_Impl, IFileDialogCustomize,
        IFileDialogEvents, IFileDialogEvents_Impl, IFileOpenDialog, IShellItem, FDE_OVERWRITE_RESPONSE,
        FDE_SHAREVIOLATION_RESPONSE, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, SIGDN_FILESYSPATH,
    };

    const BTN_USE_FOLDER: u32 = 1001;

    unsafe fn shell_item_path(item: &IShellItem) -> Option<String> {
        let raw = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
        let s = raw.to_string().ok();
        CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
        s.filter(|p| !p.is_empty())
    }

    #[implement(IFileDialogEvents, IFileDialogControlEvents)]
    struct UseFolderEvents {
        chosen: Arc<Mutex<Option<String>>>,
    }

    impl IFileDialogEvents_Impl for UseFolderEvents_Impl {
        fn OnFileOk(&self, _pfd: Ref<'_, IFileDialog>) -> WinResult<()> { Err(E_NOTIMPL.into()) }
        fn OnFolderChanging(&self, _pfd: Ref<'_, IFileDialog>, _psi: Ref<'_, IShellItem>) -> WinResult<()> { Err(E_NOTIMPL.into()) }
        fn OnFolderChange(&self, _pfd: Ref<'_, IFileDialog>) -> WinResult<()> { Ok(()) }
        fn OnSelectionChange(&self, _pfd: Ref<'_, IFileDialog>) -> WinResult<()> { Ok(()) }
        fn OnShareViolation(&self, _pfd: Ref<'_, IFileDialog>, _psi: Ref<'_, IShellItem>) -> WinResult<FDE_SHAREVIOLATION_RESPONSE> { Err(E_NOTIMPL.into()) }
        fn OnTypeChange(&self, _pfd: Ref<'_, IFileDialog>) -> WinResult<()> { Ok(()) }
        fn OnOverwrite(&self, _pfd: Ref<'_, IFileDialog>, _psi: Ref<'_, IShellItem>) -> WinResult<FDE_OVERWRITE_RESPONSE> { Err(E_NOTIMPL.into()) }
    }

    impl IFileDialogControlEvents_Impl for UseFolderEvents_Impl {
        fn OnItemSelected(&self, _pfdc: Ref<'_, IFileDialogCustomize>, _id: u32, _item: u32) -> WinResult<()> { Ok(()) }
        fn OnButtonClicked(&self, pfdc: Ref<'_, IFileDialogCustomize>, id: u32) -> WinResult<()> {
            if id != BTN_USE_FOLDER {
                return Ok(());
            }
            if let Some(cust) = pfdc.as_ref() {
                if let Ok(fd) = cust.cast::<IFileDialog>() {
                    unsafe {
                        let picked = fd
                            .GetCurrentSelection()
                            .ok()
                            .and_then(|it| shell_item_path(&it))
                            .filter(|p| std::path::Path::new(p).is_dir())
                            .or_else(|| fd.GetFolder().ok().and_then(|it| shell_item_path(&it)));
                        if let Some(folder) = picked {
                            if let Ok(mut g) = self.chosen.lock() {
                                *g = Some(folder);
                            }
                            let _ = fd.Close(ERROR_CANCELLED.to_hresult());
                        }
                    }
                }
            }
            Ok(())
        }
        fn OnCheckButtonToggled(&self, _pfdc: Ref<'_, IFileDialogCustomize>, _id: u32, _checked: BOOL) -> WinResult<()> { Ok(()) }
        fn OnControlActivating(&self, _pfdc: Ref<'_, IFileDialogCustomize>, _id: u32) -> WinResult<()> { Ok(()) }
    }

    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let result = (|| -> Result<Option<PickedMedia>, String> {
            let dlg: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).map_err(|e| e.message())?;
            let opts = dlg.GetOptions().map_err(|e| e.message())?;
            dlg.SetOptions(opts | FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)
                .map_err(|e| e.message())?;
            let _ = dlg.SetTitle(&HSTRING::from(title));
            let filters = [
                COMDLG_FILTERSPEC { pszName: w!("Images (PNG, JPG, WebP, GIF)"), pszSpec: w!("*.png;*.jpg;*.jpeg;*.webp;*.gif") },
                COMDLG_FILTERSPEC { pszName: w!("All files"), pszSpec: w!("*.*") },
            ];
            let _ = dlg.SetFileTypes(&filters);
            if let Ok(cust) = dlg.cast::<IFileDialogCustomize>() {
                let _ = cust.AddPushButton(BTN_USE_FOLDER, w!("Use this folder"));
            }
            let chosen = Arc::new(Mutex::new(None::<String>));
            let handler: IFileDialogEvents = UseFolderEvents { chosen: chosen.clone() }.into();
            let cookie = dlg.Advise(&handler).ok();
            let parent = if owner != 0 { Some(HWND(owner as *mut core::ffi::c_void)) } else { None };
            let show_res = dlg.Show(parent);
            if let Some(c) = cookie {
                let _ = dlg.Unadvise(c);
            }
            if let Some(folder) = chosen.lock().ok().and_then(|mut g| g.take()) {
                return Ok(Some(PickedMedia { kind: "folder", path: folder }));
            }
            if let Err(e) = show_res {
                if e.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(e.message());
            }
            let item = dlg.GetResult().map_err(|e| e.message())?;
            let Some(p) = shell_item_path(&item) else { return Ok(None) };
            let kind = if std::path::Path::new(&p).is_dir() { "folder" } else { "file" };
            Ok(Some(PickedMedia { kind, path: p }))
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

/// v2.0.0 Beta.2: neither AppleScript `choose file` nor zenity/kdialog can pick "an image OR a folder" in one panel,
/// so off Windows this is an image dialog first and, only if that one is cancelled, a "choose a folder instead" dialog
/// (cancel both = Ok(None)).
#[cfg(not(windows))]
fn pick_image_or_folder_native(_owner: isize, title: &str) -> Result<Option<PickedMedia>, String> {
    if let Some(path) = unix_dialogs::pick_image(title)? {
        return Ok(Some(PickedMedia { kind: "file", path }));
    }
    Ok(unix_dialogs::pick_folder("Or choose a folder instead")?.map(|path| PickedMedia { kind: "folder", path }))
}

// ==== Pickers outside Windows — macOS and Linux ====
/// v2.0.0 Beta.2: text that is safe inside an AppleScript "..." literal: no quote, no backslash, no control char
/// (so a title can never close the literal and inject script), max 80 chars.
#[cfg_attr(windows, allow(dead_code))]
fn applescript_safe_text(s: &str) -> String {
    let t: String = s.chars().filter(|c| !matches!(c, '"' | '\\') && !c.is_control()).take(80).collect();
    let t = t.trim();
    if t.is_empty() { "Select".to_string() } else { t.to_string() }
}

/// v2.0.0 Beta.2: one path per line from a dialog's stdout (empty lines dropped, CR tolerated).
#[cfg_attr(windows, allow(dead_code))]
fn dialog_output_paths(stdout: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(stdout)
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .filter(|l| !l.is_empty())
        .map(String::from)
        .collect()
}

/// v2.0.0 Beta.2 native pickers off Windows: std::process::Command only (argv, never a shell), zero new crates.
/// macOS: /usr/bin/osascript `choose folder` / `choose file`; Linux & other Unix: zenity, then kdialog.
#[cfg(not(windows))]
mod unix_dialogs {
    use super::dialog_output_paths;
    use std::process::{Command, Stdio};

    /// What one dialog run produced.
    pub(super) enum DialogRun {
        Picked(Vec<String>),
        Cancelled,
    }

    /// A chosen folder without its trailing slash (matches the Windows picker), "/" stays "/".
    fn folder_path(p: String) -> String {
        let t = p.trim_end_matches('/');
        if t.is_empty() { "/".into() } else { t.to_string() }
    }

    pub(super) fn pick_folder(title: &str) -> Result<Option<String>, String> {
        match folder_dialog(title)? {
            DialogRun::Picked(v) => Ok(v.into_iter().next().map(folder_path)),
            DialogRun::Cancelled => Ok(None),
        }
    }

    pub(super) fn pick_files(title: &str) -> Result<Vec<String>, String> {
        match files_dialog(title)? {
            DialogRun::Picked(v) => Ok(v),
            DialogRun::Cancelled => Ok(Vec::new()),
        }
    }

    pub(super) fn pick_image(title: &str) -> Result<Option<String>, String> {
        match image_dialog(title)? {
            DialogRun::Picked(v) => Ok(v.into_iter().next()),
            DialogRun::Cancelled => Ok(None),
        }
    }

    // ---------------------------------------------------------------- macOS: osascript (AppleScript)

    #[cfg(target_os = "macos")]
    fn run_osascript(lines: &[String]) -> Result<DialogRun, String> {
        let mut cmd = Command::new("/usr/bin/osascript");
        for line in lines {
            cmd.arg("-e").arg(line);
        }
        let out = cmd.stdin(Stdio::null()).output().map_err(|e| format!("could not start osascript: {e}"))?;
        if out.status.success() {
            return Ok(DialogRun::Picked(dialog_output_paths(&out.stdout)));
        }
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-128") {
            return Ok(DialogRun::Cancelled); // "User canceled. (-128)"
        }
        Err(format!("macOS file dialog failed: {}", err.trim()))
    }

    #[cfg(target_os = "macos")]
    fn folder_dialog(title: &str) -> Result<DialogRun, String> {
        let t = super::applescript_safe_text(title);
        run_osascript(&[format!("POSIX path of (choose folder with prompt \"{t}\")")])
    }

    #[cfg(target_os = "macos")]
    fn files_dialog(title: &str) -> Result<DialogRun, String> {
        let t = super::applescript_safe_text(title);
        run_osascript(&[
            format!("set picked to choose file with prompt \"{t}\" with multiple selections allowed"),
            "set out to \"\"".into(),
            "repeat with f in picked".into(),
            "set out to out & POSIX path of (f as alias) & linefeed".into(),
            "end repeat".into(),
            "return out".into(),
        ])
    }

    #[cfg(target_os = "macos")]
    fn image_dialog(title: &str) -> Result<DialogRun, String> {
        let t = super::applescript_safe_text(title);
        run_osascript(&[format!("POSIX path of (choose file with prompt \"{t}\" of type {{\"public.image\"}})")])
    }

    // ---------------------------------------------------------------- Linux / other Unix: zenity, then kdialog

    /// Runs the first installed dialog tool. Exit 0 = picked, 1 = cancelled; an error only when none is installed.
    #[cfg(not(target_os = "macos"))]
    fn run_first_available(candidates: &[(&str, Vec<String>)]) -> Result<DialogRun, String> {
        for (prog, args) in candidates {
            let out = match Command::new(prog).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output() {
                Ok(out) => out,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("could not start {prog}: {e}")),
            };
            return match out.status.code() {
                Some(0) => Ok(DialogRun::Picked(dialog_output_paths(&out.stdout))),
                Some(1) => Ok(DialogRun::Cancelled),
                other => Err(format!("{prog} file dialog failed (exit {other:?})")),
            };
        }
        Err("No native file dialog found: install zenity (GNOME) or kdialog (KDE).".into())
    }

    #[cfg(not(target_os = "macos"))]
    fn start_dir() -> String {
        std::env::var("HOME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| ".".into())
    }

    #[cfg(not(target_os = "macos"))]
    fn folder_dialog(title: &str) -> Result<DialogRun, String> {
        run_first_available(&[
            ("zenity", vec!["--file-selection".into(), "--directory".into(), format!("--title={title}")]),
            ("kdialog", vec!["--title".into(), title.into(), "--getexistingdirectory".into(), start_dir()]),
        ])
    }

    #[cfg(not(target_os = "macos"))]
    fn files_dialog(title: &str) -> Result<DialogRun, String> {
        run_first_available(&[
            (
                "zenity",
                vec!["--file-selection".into(), "--multiple".into(), "--separator=\n".into(), format!("--title={title}")],
            ),
            (
                "kdialog",
                vec![
                    "--title".into(),
                    title.into(),
                    "--getopenfilename".into(),
                    start_dir(),
                    "--multiple".into(),
                    "--separate-output".into(),
                ],
            ),
        ])
    }

    #[cfg(not(target_os = "macos"))]
    fn image_dialog(title: &str) -> Result<DialogRun, String> {
        const PATTERNS: &str = "*.png *.jpg *.jpeg *.gif *.webp *.bmp *.svg";
        run_first_available(&[
            (
                "zenity",
                vec![
                    "--file-selection".into(),
                    format!("--title={title}"),
                    format!("--file-filter=Images | {PATTERNS}"),
                    "--file-filter=All files | *".into(),
                ],
            ),
            (
                "kdialog",
                vec!["--title".into(), title.into(), "--getopenfilename".into(), start_dir(), format!("Images ({PATTERNS})")],
            ),
        ])
    }
}

// ==== Pop-out windows, quit and the Left Alt key ====
/// Pop-out panel ids: short lowercase identifiers only (they become part of a window label and a URL).
fn valid_panel_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 32 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Open one dock panel in its own frameless secondary window (multi-monitor pop-out) at
/// http://127.0.0.1:<port>/?popout=<panel_id>#token=<token>, reusing the per-launch token and the same local server.
/// Async on purpose: creating a window from a synchronous command can deadlock on Windows.
#[tauri::command]
async fn win_open_popout(app: AppHandle, panel_id: String, title: String) -> Result<(), String> {
    if !valid_panel_id(&panel_id) {
        return Err("invalid panel id".into());
    }
    let label = format!("popout-{panel_id}");
    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        return existing.set_focus().map_err(|e| e.to_string());
    }
    let (port, token) = app
        .state::<Shell>()
        .endpoint
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| "local server not ready".to_string())?;
    let url = format!("http://127.0.0.1:{port}/?popout={panel_id}#token={token}");
    let parsed = url.parse().map_err(|_| "invalid local URL".to_string())?;
    let clean_title: String = title.chars().filter(|c| !c.is_control()).take(60).collect();
    let win = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(parsed))
        .additional_browser_args(webview_args())
        .on_navigation(move |u| is_app_url(u, port))
        .title(format!("{} - Hivemind Desktop", if clean_title.is_empty() { "Panel" } else { clean_title.as_str() }))
        .inner_size(760.0, 560.0)
        .min_inner_size(360.0, 240.0)
        .decorations(false)
        .resizable(true)
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    grant_local_microphone(&win, port);
    restore_resize_borders(&win);
    apply_first_frame_background(&win);
    install_alt_menu_guard(&win);
    restore_window_state(&app, &win, 360.0, 240.0);
    let _ = win.show();
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// v1.3.31: physical Left Alt check for cross-pane / cross-app camera-lens zoom (`web/lens_zoom.js`).
/// Returns true only when Left Alt (`VK_LMENU`) is physically held while Right Alt, Ctrl, and Shift are all up.
#[tauri::command]
fn win_left_alt_held() -> bool {
    left_alt_only_held()
}

/// v1.3.31: relay main-pane Left Alt state into the active browser tab so cross-pane Left Alt + wheel prevents page scroll on tick 1.
#[tauri::command]
fn win_sync_left_alt(app: AppHandle, down: bool) {
    native_browser::sync_left_alt(&app, down);
}

#[cfg(windows)]
pub(crate) fn left_alt_only_held() -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_LMENU, VK_RMENU, VK_SHIFT};
    // SAFETY: GetAsyncKeyState is a read-only Win32 query of live physical key state across all threads/windows.
    unsafe {
        GetAsyncKeyState(i32::from(VK_LMENU.0)) < 0
            && GetAsyncKeyState(i32::from(VK_RMENU.0)) >= 0
            && GetAsyncKeyState(i32::from(VK_CONTROL.0)) >= 0
            && GetAsyncKeyState(i32::from(VK_SHIFT.0)) >= 0
    }
}

#[cfg(not(windows))]
pub(crate) fn left_alt_only_held() -> bool {
    false
}

// ==== Server start — token for this launch, server files and Node, a free port, and the health check ====

/// 32 random bytes from the OS CSPRNG as 64 lowercase hex chars.
fn random_token() -> String {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).expect("OS random generator unavailable");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// `server/index.mjs`: explicit override, next to the exe (or any parent: dev tree target/release), or bundled resources.
fn find_server_entry(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("HIVEMIND_SERVER_ENTRY") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let rel = Path::new("server").join("index.mjs");
    if let Ok(exe) = std::env::current_exe() {
        for dir in exe.ancestors().skip(1).take(6) {
            let c = dir.join(&rel);
            if c.is_file() {
                return Some(c);
            }
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        let c = res.join(&rel);
        if c.is_file() {
            return Some(c);
        }
    }
    None
}

/// node.exe: HIVEMIND_NODE override, PATH, then the standard installer location.
fn find_node() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("HIVEMIND_NODE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let c = dir.join(exe);
            if c.is_file() {
                return Some(c);
            }
        }
    }
    for var in ["ProgramFiles", "ProgramW6432", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(var) {
            for sub in ["nodejs", "Programs\\nodejs"] {
                let c = Path::new(&base).join(sub).join(exe);
                if c.is_file() {
                    return Some(c);
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(c) = unix_node_fallback() {
            return Some(c);
        }
    }
    None
}

/// Apps started from Finder or a desktop launcher get a minimal PATH, so also check the usual installs.
#[cfg(not(windows))]
fn unix_node_fallback() -> Option<PathBuf> {
    let fixed = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];
    if let Some(c) = fixed.iter().map(PathBuf::from).find(|c| c.is_file()) {
        return Some(c);
    }
    let home = PathBuf::from(std::env::var_os("HOME").filter(|h| !h.is_empty())?);
    let volta = home.join(".volta").join("bin").join("node");
    if volta.is_file() {
        return Some(volta);
    }
    // newest ~/.nvm/versions/node/v<major>.<minor>.<patch>/bin/node
    let version = |name: &str| -> Option<(u64, u64, u64)> {
        let mut it = name.strip_prefix('v')?.split('.').map(|n| n.parse::<u64>().ok());
        Some((it.next()??, it.next()??, it.next()??))
    };
    std::fs::read_dir(home.join(".nvm").join("versions").join("node"))
        .ok()?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let v = version(e.file_name().to_str()?)?;
            let c = e.path().join("bin").join("node");
            c.is_file().then_some((v, c))
        })
        .max_by_key(|(v, _)| *v)
        .map(|(_, c)| c)
}

/// 4789 when free, otherwise any free loopback port.
fn pick_port() -> u16 {
    if TcpListener::bind(("127.0.0.1", PREFERRED_PORT)).is_ok() {
        return PREFERRED_PORT;
    }
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(PREFERRED_PORT)
}

/// GET /api/health over plain loopback TCP; true when OUR server (auth on) answers 200 ok.
fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let req = format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = s.read_to_string(&mut body);
    body.starts_with("HTTP/1.1 200") && body.contains("\"ok\":true") && body.contains("\"name\":\"hivemind-desktop\"")
}

// ==== Update status — the small HTTP reader of the splash ====
/// GET /api/updates/boot-status over plain loopback TCP (v1.3.15 Discord-style splash update gate).
#[derive(Debug, Clone, Deserialize)]
struct BootUpdateResp {
    #[serde(default)]
    state: String,
    #[serde(default)]
    stage: Option<String>,
    #[serde(default)]
    pct: Option<f32>,
    #[serde(default)]
    version: Option<String>,
    /// v1.3.30 "staged": the verified installer the shell runs itself (seamless single-splash handoff).
    #[serde(default)]
    installer: Option<String>,
    #[serde(default)]
    sha256: Option<String>,
}

/// Byte offset of the first `needle` in `hay` (None when absent).
fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// Decode plain or HTTP/1.1 Transfer-Encoding: chunked response body cleanly.
/// v1.3.35: works on raw bytes and converts to text only once at the end, so a chunk boundary that falls inside a
/// multi-byte UTF-8 character can never panic (slicing a `&str` there did), and a non-UTF-8 body never aborts the read.
fn decode_http_response_body(raw: &[u8]) -> Option<String> {
    let split = find_bytes(raw, b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let body = &raw[split + 4..];
    let first_line = head.lines().next()?;
    if !first_line.starts_with("HTTP/1.1 200") && !first_line.starts_with("HTTP/1.0 200") {
        return None;
    }
    let is_chunked = head
        .lines()
        .any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.to_ascii_lowercase().contains("chunked"));
    if !is_chunked {
        return Some(String::from_utf8_lossy(body).trim().to_string());
    }
    let mut out: Vec<u8> = Vec::new();
    let mut rest = body;
    loop {
        let eol = find_bytes(rest, b"\r\n")?;
        let size_line = std::str::from_utf8(&rest[..eol]).ok()?;
        let after_size = &rest[eol + 2..];
        let hex = size_line.split(';').next().unwrap_or("").trim();
        let len = usize::from_str_radix(hex, 16).ok()?;
        if len == 0 {
            break;
        }
        if after_size.len() < len {
            return None;
        }
        out.extend_from_slice(&after_size[..len]);
        rest = after_size[len..].strip_prefix(b"\r\n").unwrap_or(&after_size[len..]);
    }
    Some(String::from_utf8_lossy(&out).trim().to_string())
}

fn boot_update_status(port: u16, token: &str) -> Option<BootUpdateResp> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    let _ = s.set_read_timeout(Some(Duration::from_secs(15)));
    let req = format!(
        "GET /api/updates/boot-status?seamless=1 HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-hivemind-token: {token}\r\nConnection: close\r\n\r\n"
    );
    s.write_all(req.as_bytes()).ok()?;
    let mut raw: Vec<u8> = Vec::new();
    let _ = s.read_to_end(&mut raw);
    let body = decode_http_response_body(&raw)?;
    serde_json::from_str::<BootUpdateResp>(&body).ok()
}

/// " v1.2.3" for status texts (empty when the version is unknown).
fn version_tag(resp: &BootUpdateResp) -> String {
    resp.version.as_deref().filter(|v| !v.is_empty()).map(|v| format!(" v{v}")).unwrap_or_default()
}

/// Pure helper (v1.3.30 honest bar): status text + real boot step + sub-progress for one boot-status answer.
/// Downloading follows the real percentage inside step 3/5; verifying ends step 3; installing / staged is step 4/5.
fn splash_update_step(resp: &BootUpdateResp) -> (String, BootStep, f32) {
    let tag = version_tag(resp);
    match resp.stage.as_deref().unwrap_or("") {
        "downloading" => {
            let pct = resp.pct.unwrap_or(0.0);
            let pct = if pct.is_nan() { 0.0 } else { pct.clamp(0.0, 100.0) };
            let msg = if pct >= 1.0 {
                format!("Downloading update{tag}... {}%", pct.round() as u32)
            } else {
                format!("Downloading update{tag}...")
            };
            (msg, BootStep::Downloading, boot_progress::download_sub(pct, false))
        }
        "verifying" => (format!("Verifying update{tag}..."), BootStep::Downloading, boot_progress::download_sub(100.0, true)),
        "installing" | "staged" => (format!("Installing update{tag}..."), BootStep::Installing, 0.0),
        _ => ("Checking for updates...".into(), BootStep::Checking, 0.5),
    }
}

// ==== Server process — started hidden, flushed, then ended with its whole tree (STU-01, DAT-02) ====
fn log_path() -> PathBuf {
    if let Some(dir) = data_dir() {
        let _ = std::fs::create_dir_all(&dir);
        return dir.join("hivemind-desktop-server.log");
    }
    std::env::temp_dir().join("hivemind-desktop-server.log")
}

fn spawn_backend(node: &Path, entry: &Path, port: u16, token: &str) -> std::io::Result<Child> {
    let root = entry.parent().and_then(|p| p.parent()).unwrap_or_else(|| Path::new("."));
    let log = std::fs::File::create(log_path()).ok();
    let mut cmd = Command::new(node);
    cmd.arg(entry)
        .current_dir(root)
        .env("PORT", port.to_string())
        .env("HIVEMIND_ACCESS_TOKEN", token)
        .env("HIVEMIND_PARENT_PID", std::process::id().to_string())
        .stdin(Stdio::null());
    if let Ok(exe) = std::env::current_exe() {
        cmd.env("HIVEMIND_EXEC_HELPER", &exe);
        cmd.env("HIVEMIND_APP_EXE", exe); // v1.2.34: what the one-click update starts again after the silent install
    }
    match log.and_then(|f| f.try_clone().ok().map(|g| (f, g))) {
        Some((out, err)) => cmd.stdout(out).stderr(err),
        None => cmd.stdout(Stdio::null()).stderr(Stdio::null()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    // Own process group, so shutdown can signal the server and every worker it started.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()
}

/// v2.2.1 (DAT-02): ask the local server to flush SQLite / state.json cleanly before force-killing its process tree.
/// Bounded to <= 800 ms total so exit can never hang even if the server is wedged.
fn flush_backend_before_kill(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let Some((port, token)) = shell.endpoint.lock().ok().and_then(|g| g.clone()) else { return };
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    if let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
        use std::io::{Read, Write};
        let req = format!(
            "POST /api/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nx-hivemind-token: {token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
        );
        if stream.write_all(req.as_bytes()).is_ok() {
            let mut buf = [0u8; 256];
            let _ = stream.read(&mut buf);
        }
    }
}

/// Kill the Node backend and every child it started (workers, terminal, GPU helper).
fn kill_backend(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let Some(mut child) = shell.backend.lock().ok().and_then(|mut g| g.take()) else { return };
    flush_backend_before_kill(app);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    // SIGTERM the whole group so the server's shutdown handler flushes state and stops its workers,
    // give it ~1.5 s, then SIGKILL whatever is left of the group before the direct kill below.
    #[cfg(unix)]
    {
        let group = format!("-{}", child.id());
        let signal_group = |sig: &str| {
            let _ = Command::new("/bin/kill")
                .args([sig, "--", group.as_str()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        };
        signal_group("-TERM");
        let t = std::time::Instant::now();
        while t.elapsed() < std::time::Duration::from_millis(1500) {
            if matches!(child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        signal_group("-KILL");
    }
    let _ = child.kill();
    let _ = child.wait();
}

// ==== Our own address — microphone and navigation stay inside it ====
/// Grant microphone access (GPT Realtime Voice / local speech) to the local server origin only.
#[cfg(windows)]
fn grant_local_microphone(win: &WebviewWindow, port: u16) {
    let _ = win.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS,
            COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        };
        use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let handler = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            let mut uri = windows::core::PWSTR::null();
            args.Uri(&mut uri)?;
            let uri = take_pwstr(uri);
            let wanted = kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE || kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS;
            if wanted && is_local_origin(&uri, port) {
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    });
}

#[cfg(not(windows))]
fn grant_local_microphone(_win: &WebviewWindow, _port: u16) {}

/// v1.2.26 audit R4: microphone / notification permission only for OUR local server origin. The old prefix test
/// (`starts_with("http://127.0.0.1:")`) also matched `http://127.0.0.1:4789@evil.example/` (userinfo trick) and any
/// other local port (a dev server the user runs), so the permission went to pages that are not Hivemind Desktop.
fn is_local_origin(uri: &str, port: u16) -> bool {
    uri.parse::<tauri::Url>().map(|u| is_app_url(&u, port)).unwrap_or(false)
}

/// v1.2.26 audit R4: true only for a URL served by OUR local server: http, host exactly 127.0.0.1, our port, no
/// user-info (also a `blob:` URL of that origin, and about:blank). The capability grants the shell commands to every
/// `http://127.0.0.1:*` page, so `main` / pop-out windows must never navigate to another local web server (a dev
/// server on :3000 would otherwise get win_set_start_with_windows, win_pick_folder, ...). Links in chat never navigate
/// (they open through the server); this is the defence-in-depth net for anything that would.
fn is_app_url(url: &tauri::Url, port: u16) -> bool {
    match url.scheme() {
        "http" => {
            url.host_str() == Some("127.0.0.1")
                && url.port_or_known_default() == Some(port)
                && url.username().is_empty()
                && url.password().is_none()
        }
        "blob" => url.path().parse::<tauri::Url>().map(|inner| inner.scheme() == "http" && is_app_url(&inner, port)).unwrap_or(false),
        "about" => url.path() == "blank",
        _ => false,
    }
}

// ==== Data folder and start-up settings ====

/// Same folder the Node server uses: HIVEMIND_DESKTOP_DATA_DIR, else %APPDATA%\HivemindDesktop.
fn data_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("HIVEMIND_DESKTOP_DATA_DIR").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(d));
    }
    if cfg!(windows) {
        let base = std::env::var_os("APPDATA")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("USERPROFILE").map(|h| Path::new(&h).join("AppData").join("Roaming")))?;
        return Some(base.join("HivemindDesktop"));
    }
    // macOS: same folder as the Node server (server/state_store.mjs).
    if cfg!(target_os = "macos") {
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
        return Some(Path::new(&home).join("Library").join("Application Support").join("HivemindDesktop"));
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| Path::new(&h).join(".config")))?;
    Some(base.join("HivemindDesktop"))
}

/// Lenient JSON file read: missing file, UTF-8 BOM or bad JSON never panic.
fn read_json(path: &Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// v2.5.1: the server's small plain-JSON mirror of the switches the shell needs before the server runs.
const SHELL_SETTINGS_FILE: &str = "shell-settings.json";
/// Both mean "SQLite owns the settings now" (server/db_migrate.mjs): state.json is then a frozen pre-v2 copy.
const V2_MIGRATED_FILES: [&str; 2] = ["v2_migrated.marker", "hivemind.db"];

/// v2.5.1: where the shell reads one boolean switch from at startup, as a `{ "settings": { … } }` document:
///  1. shell-settings.json (flat, or nested under `settings`) when it holds a real boolean for `key`;
///  2. legacy state.json, ONLY while the data folder was never migrated to SQLite (afterwards it is stale);
///  3. None -> the caller's default.
fn startup_settings(dir: &Path, key: &str) -> Option<serde_json::Value> {
    let mirrored = read_json(&dir.join(SHELL_SETTINGS_FILE))
        .and_then(|v| v.get(key).or_else(|| v.get("settings")?.get(key))?.as_bool());
    if let Some(on) = mirrored {
        return Some(serde_json::json!({ "settings": { key: on } }));
    }
    if V2_MIGRATED_FILES.iter().any(|f| dir.join(f).exists()) {
        return None;
    }
    read_json(&dir.join("state.json"))
}

/// Startup value of `closeToTray` (SET-04 default true: the × button hides to the system tray; Exit quits).
fn initial_close_to_tray() -> bool {
    close_to_tray_in(data_dir())
}

fn close_to_tray_in(dir: Option<PathBuf>) -> bool {
    dir.and_then(|d| startup_settings(&d, "closeToTray"))
        .and_then(|v| v.get("settings")?.get("closeToTray")?.as_bool())
        .unwrap_or(true)
}

fn close_to_tray_active(app: &AppHandle) -> bool {
    app.try_state::<Shell>()
        .map(|s| s.tray_ok.load(Ordering::SeqCst) && s.close_to_tray.load(Ordering::SeqCst))
        .unwrap_or(false)
}

// ==== Taskbar presence and window guards ====

/// v1.2.15 taskbar / Alt+Tab presence: Windows 10 Explorer sometimes drops a window that was shown while DWM-cloaked
/// from the taskbar and the Alt+Tab switcher. Re-assert it on every uncloak / tray restore / single-instance restore:
/// WS_EX_APPWINDOW set, WS_EX_TOOLWINDOW cleared, then SWP_FRAMECHANGED so Explorer re-reads the style.
#[cfg(windows)]
fn ensure_app_window_style(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, GWL_STYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE,
        SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW, WS_SYSMENU,
    };
    // SAFETY: plain style read / write + frame refresh on a top-level window HWND. Usually one of this process's own
    // windows, but on single-instance restore the HWND belongs to ANOTHER (already running) Hivemind Desktop instance
    // (found by title + verified exe path); Get/SetWindowLongPtrW and SetWindowPos are safe on a foreign HWND and fail
    // harmlessly if that window was destroyed in the meantime.
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = (ex | WS_EX_APPWINDOW.0 as isize) & !(WS_EX_TOOLWINDOW.0 as isize);
        if want != ex {
            let _ = SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
        }
        // v1.2.16: Alt+Tab lists a frameless window reliably only with a system menu (invisible without a caption).
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        if style & WS_SYSMENU.0 as isize == 0 {
            let _ = SetWindowLongPtrW(hwnd, GWL_STYLE, style | WS_SYSMENU.0 as isize);
        }
        let _ = SetWindowPos(hwnd, None, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_NOACTIVATE);
    }
}

/// Swallow lone-Alt (and F10) menu-mode activation (`WM_SYSCOMMAND` with `SC_KEYMENU` and `lParam == 0`) on frameless
/// windows that carry `WS_SYSMENU` for Alt+Tab presence. Without this, pressing and releasing Alt alone puts the window
/// into hidden Windows menu mode and steals focus from the chat box (so the next Down-arrow pops open the native system
/// menu at top-left). `Alt+Space` passes `lParam == 0x20` (`' '`), `Alt+F4` sends `SC_CLOSE`, and `Alt+Tab` / `Alt+Enter`
/// / `Alt+L` / `AltGr` / `Alt+drag` never send `SC_KEYMENU` with `lParam == 0`, so all of them keep working untouched.
#[cfg(windows)]
const ALT_MENU_SUBCLASS_ID: usize = 0x484D_414C;

#[cfg(windows)]
unsafe extern "system" fn alt_menu_subclass_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    subclass_id: usize,
    _ref_data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::Foundation::LRESULT;
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{SC_KEYMENU, WM_NCDESTROY, WM_SYSCOMMAND};
    if msg == WM_SYSCOMMAND && (wparam.0 & 0xFFF0) == SC_KEYMENU as usize && lparam.0 == 0 {
        return LRESULT(0);
    }
    if msg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(alt_menu_subclass_proc), subclass_id);
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

#[cfg(windows)]
fn install_alt_menu_guard(win: &WebviewWindow) {
    let _ = win.set_background_color(Some(DARK_WINDOW_BG));
    let w = win.clone();
    let _ = win.run_on_main_thread(move || {
        use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};
        use windows::Win32::UI::Shell::SetWindowSubclass;
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, GWL_STYLE, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
        };
        if let Ok(hwnd) = w.hwnd() {
            let dark: i32 = 1;
            // SAFETY: called on the UI thread that owns `hwnd`; `dark` is a live stack i32 and
            // the subclass is removed on WM_NCDESTROY.
            unsafe {
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_USE_IMMERSIVE_DARK_MODE,
                    &dark as *const i32 as *const _,
                    std::mem::size_of::<i32>() as u32,
                );
                let _ = SetWindowSubclass(hwnd, Some(alt_menu_subclass_proc), ALT_MENU_SUBCLASS_ID, 0);
            }
        }
        // Ensure wry's child WRY_WEBVIEW host carries WS_CLIPSIBLINGS | WS_CLIPCHILDREN so sibling child webviews clip cleanly.
        let _ = w.with_webview(|wv| unsafe {
            let mut host = windows::Win32::Foundation::HWND::default();
            if wv.controller().ParentWindow(&mut host).is_ok() && !host.0.is_null() {
                let st = GetWindowLongPtrW(host, GWL_STYLE);
                let want = (WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0) as isize;
                if (st & want) != want {
                    SetWindowLongPtrW(host, GWL_STYLE, st | want);
                }
            }
        });
    });
}

#[cfg(not(windows))]
fn install_alt_menu_guard(_win: &WebviewWindow) {}

/// v2.0.0 Beta.2: dark first frame on EVERY OS (before, only the Windows-only install_alt_menu_guard set it, so
/// macOS/Linux flashed white on boot). Windows keeps its exact existing color (the guard sets the same value again).
#[cfg(windows)]
const FIRST_FRAME_BG: tauri::window::Color = DARK_WINDOW_BG;
/// Off Windows: the app's `--bg` (#18191c).
#[cfg(not(windows))]
const FIRST_FRAME_BG: tauri::window::Color = tauri::window::Color(24, 25, 28, 255);

fn apply_first_frame_background(win: &WebviewWindow) {
    let _ = win.set_background_color(Some(FIRST_FRAME_BG));
}

/// v1.2.34: with Tauri's multi-webview support compiled in, a frameless window no longer gets its resize borders at
/// creation; switching `resizable` on (it already is) makes Tauri add them.
fn restore_resize_borders(win: &WebviewWindow) {
    let _ = win.set_resizable(true);
}

/// v1.2.16: explicitly (re-)register a window with the Windows taskbar + Alt+Tab through the shell's ITaskbarList.
/// Windows 10 Explorer skips a window whose HSHELL_WINDOWCREATED arrived while it was DWM-cloaked, and a later
/// uncloak + style refresh alone never adds it back; DeleteTab + AddTab forces a fresh taskbar button. Works on any
/// thread (STA, MTA or none) and on a foreign HWND.
///
/// v1.3.25 taskbar click minimize: NEVER call ITaskbarList::ActivateTab or ::SetActiveAlt here. Both fake Explorer's
/// "active button" state apart from the real foreground window, and it sticks: the button stays drawn pressed whatever
/// window is in front, so every click takes Explorer's "minimize the active window" branch, which then never reaches
/// `main` - clicking the taskbar icon neither minimizes nor restores it. Verified live on Windows 10 by bisecting:
/// DeleteTab + AddTab alone = click minimizes / restores; ActivateTab alone or SetActiveAlt alone = broken. The real
/// activation that always follows (set_focus / SetForegroundWindow) gives Explorer the active button the normal way.
#[cfg(windows)]
fn register_taskbar_tab(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{ITaskbarList, TaskbarList};
    // SAFETY: COM init is balanced (CoUninitialize only when this call's CoInitializeEx succeeded: S_OK / S_FALSE);
    // on RPC_E_CHANGED_MODE the thread already is an MTA, COM is usable and that apartment is not ours to tear down.
    // The ITaskbarList smart pointer is dropped before CoUninitialize. ITaskbarList calls on a destroyed HWND just fail.
    unsafe {
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let owns_init = init.is_ok();
        if owns_init || init == RPC_E_CHANGED_MODE {
            if let Ok(taskbar) = CoCreateInstance::<_, ITaskbarList>(&TaskbarList, None, CLSCTX_INPROC_SERVER) {
                if taskbar.HrInit().is_ok() {
                    let _ = taskbar.DeleteTab(hwnd);
                    let _ = taskbar.AddTab(hwnd);
                }
            }
        }
        if owns_init {
            CoUninitialize();
        }
    }
}

/// v1.2.16: make Explorer see `main` appear UNCLOAKED. Called right after the uncloak while the 1:1 opaque reveal
/// window still covers `main` (or, without a jigsaw, under the topmost splash): app-window style first, then a
/// back-to-back SW_HIDE -> SW_SHOWNA, which sends Explorer a genuine uncloaked HSHELL_WINDOWCREATED (taskbar AND
/// Alt+Tab). SW_SHOWNA keeps the maximized / normal state and never steals the focus.
#[cfg(windows)]
fn reannounce_uncloaked(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE, SW_SHOWNA};
    ensure_app_window_style(hwnd);
    // SAFETY: plain show-state changes of this process's own top-level window.
    unsafe {
        let _ = ShowWindow(hwnd, SW_HIDE);
        let _ = ShowWindow(hwnd, SW_SHOWNA);
    }
}

/// `main` must always be listed in the taskbar and Alt+Tab (never a skip-taskbar / tool window).
fn ensure_taskbar_presence(main: &tauri::Window) {
    let _ = main.set_skip_taskbar(false);
    #[cfg(windows)]
    if let Ok(hwnd) = main.hwnd() {
        ensure_app_window_style(hwnd);
        register_taskbar_tab(hwnd);
    }
}

// ==== Tray — show, hide and the menu (SET-04) ====
fn show_main(app: &AppHandle) {
    if let Some(main) = app.get_window("main") {
        let _ = main.show();
        let _ = main.unminimize();
        ensure_taskbar_presence(&main);
        let _ = main.set_focus();
    }
}

fn toggle_main(app: &AppHandle) {
    let Some(main) = app.get_window("main") else { return };
    let visible = main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(false);
    if visible {
        save_window_states(app);
        let _ = main.hide();
    } else {
        show_main(app);
    }
}

/// Tray icon (the app's honey-gold hex icon): left-click shows main, right-click opens Show / Hide + Exit.
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let toggle = MenuItem::with_id(app, "tray-toggle", "Show / Hide Hivemind Desktop", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let stop_exit = MenuItem::with_id(app, "tray-stop-exit", "Stop All Bees & Exit", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "tray-exit", "Exit Hivemind Desktop", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&toggle, &separator, &stop_exit, &exit])?;
    let mut builder = TrayIconBuilder::with_id("hivemind-tray")
        .tooltip("Hivemind Desktop")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-toggle" => toggle_main(app),
            "tray-stop-exit" | "tray-exit" => {
                save_window_states(app);
                kill_backend(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

// ==== Tray sparks — drawn once, moving only while bees work ====
/// v1.2.24: blend a single RGBA pixel with additive electric light (clamped 0..255).
/// v1.2.26 audit R4: the pixel index is computed in usize (u32 `y * w * 4` overflowed - a debug-build panic - for icons
/// over ~32k px) and the colour is one [r, g, b] value (clippy: too_many_arguments).
fn blend_spark_px(buf: &mut [u8], w: u32, h: u32, x: i32, y: i32, [r, g, b]: [u8; 3], strength: f32) {
    if x < 0 || y < 0 || i64::from(x) >= i64::from(w) || i64::from(y) >= i64::from(h) || strength.is_nan() || strength <= 0.0 {
        return;
    }
    let Some(idx) = (y as usize).checked_mul(w as usize).and_then(|v| v.checked_add(x as usize)).and_then(|v| v.checked_mul(4)) else {
        return;
    };
    if idx + 3 >= buf.len() {
        return;
    }
    let a = strength.clamp(0.0, 1.0);
    buf[idx] = ((buf[idx] as f32) * (1.0 - a) + (r as f32) * a).clamp(0.0, 255.0) as u8;
    buf[idx + 1] = ((buf[idx + 1] as f32) * (1.0 - a) + (g as f32) * a).clamp(0.0, 255.0) as u8;
    buf[idx + 2] = ((buf[idx + 2] as f32) * (1.0 - a) + (b as f32) * a).clamp(0.0, 255.0) as u8;
    let out_a = (buf[idx + 3] as f32).max(255.0 * a * 0.95);
    buf[idx + 3] = out_a.clamp(0.0, 255.0) as u8;
}

/// Draw one jagged white-hot + electric-blue lightning arc between normalized points (0..1) on an RGBA tray frame.
fn draw_tray_arc(buf: &mut [u8], w: u32, h: u32, pts: &[(f32, f32)], core_r: i32) {
    let wf = w as f32;
    let hf = h as f32;
    let halo_r = core_r + (w as i32 / 24).max(1);
    for seg in pts.windows(2) {
        let (x0, y0) = (seg[0].0 * wf, seg[0].1 * hf);
        let (x1, y1) = (seg[1].0 * wf, seg[1].1 * hf);
        let steps = ((x1 - x0).hypot(y1 - y0).ceil() as i32).max(1);
        for s in 0..=steps {
            let t = s as f32 / steps as f32;
            let cx = (x0 + (x1 - x0) * t).round() as i32;
            let cy = (y0 + (y1 - y0) * t).round() as i32;
            // Outer vivid electric-blue halo
            for dy in -halo_r..=halo_r {
                for dx in -halo_r..=halo_r {
                    let d2 = dx * dx + dy * dy;
                    if d2 <= halo_r * halo_r {
                        let fall = 1.0 - ((d2 as f32).sqrt() / (halo_r as f32 + 0.5));
                        blend_spark_px(buf, w, h, cx + dx, cy + dy, [65, 168, 255], fall * 0.78);
                    }
                }
            }
            // Inner white-hot lightning core
            for dy in -core_r..=core_r {
                for dx in -core_r..=core_r {
                    if dx * dx + dy * dy <= core_r * core_r {
                        blend_spark_px(buf, w, h, cx + dx, cy + dy, [245, 251, 255], 0.96);
                    }
                }
            }
        }
    }
    // Bright spark hotspots at arc endpoints
    for &(nx, ny) in &[pts[0], pts[pts.len() - 1]] {
        let cx = (nx * wf).round() as i32;
        let cy = (ny * hf).round() as i32;
        let hr = halo_r + 1;
        for dy in -hr..=hr {
            for dx in -hr..=hr {
                let d2 = dx * dx + dy * dy;
                if d2 <= hr * hr {
                    let fall = 1.0 - ((d2 as f32).sqrt() / (hr as f32 + 0.5));
                    blend_spark_px(buf, w, h, cx + dx, cy + dy, [230, 246, 255], fall * 0.95);
                }
            }
        }
    }
}

/// v1.2.24: pre-generate [idle, spark1, spark2, spark3, spark4] RGBA frames from the honey-gold hex tray icon.
/// One jagged arc: normalized (0..1) polyline points on the tray icon.
type ArcPath<'a> = &'a [(f32, f32)];

/// Matches the splash screen's blue-white electric overpower + jagged white-hot lightning arcs.
fn build_tray_spark_frames(base_rgba: &[u8], w: u32, h: u32) -> Vec<Vec<u8>> {
    let mut frames = Vec::with_capacity(5);
    frames.push(base_rgba.to_vec());
    if w == 0 || h == 0 || base_rgba.len() != (w as usize * h as usize * 4) {
        return frames;
    }
    let core_r = (w as i32 / 36).max(1);
    let variants: &[(&[ArcPath], f32)] = &[
        // Variant 1: upper-left -> center -> lower-right crackle + top edge spark
        (&[&[(0.18, 0.28), (0.38, 0.40), (0.50, 0.34), (0.72, 0.54), (0.82, 0.72)], &[(0.32, 0.16), (0.50, 0.22), (0.68, 0.16)]], 0.72),
        // Variant 2: upper-right -> lower-left high-voltage bolt + mid seam flash
        (&[&[(0.80, 0.24), (0.60, 0.38), (0.46, 0.52), (0.24, 0.70)], &[(0.20, 0.50), (0.42, 0.46), (0.62, 0.54), (0.82, 0.48)]], 0.80),
        // Variant 3: twin forked arcs across top & bottom hex bands
        (&[&[(0.22, 0.36), (0.46, 0.28), (0.62, 0.38), (0.82, 0.30)], &[(0.26, 0.74), (0.48, 0.64), (0.60, 0.76), (0.78, 0.66)]], 0.66),
        // Variant 4: full core surge — intense blue overpower + cross-arc burst
        (&[&[(0.50, 0.14), (0.44, 0.38), (0.58, 0.54), (0.48, 0.84)], &[(0.16, 0.56), (0.38, 0.48), (0.64, 0.52), (0.86, 0.42)]], 0.88),
    ];
    for &(arcs, overpower) in variants {
        let mut buf = base_rgba.to_vec();
        // Shift warm honey-gold icon pixels toward electric sapphire-cyan blue while preserving shading & silhouette
        for px in buf.as_chunks_mut::<4>().0 {
            let a = px[3];
            if a < 16 {
                continue;
            }
            let lum = (0.299 * px[0] as f32 + 0.587 * px[1] as f32 + 0.114 * px[2] as f32) / 255.0;
            let boost = (lum * 1.25 + 0.12).clamp(0.0, 1.0);
            let er = (70.0 * boost + 25.0 * boost * boost).clamp(0.0, 255.0);
            let eg = (175.0 * boost + 60.0 * boost * boost).clamp(0.0, 255.0);
            let eb = (255.0 * (0.65 + 0.35 * boost)).clamp(0.0, 255.0);
            px[0] = (px[0] as f32 * (1.0 - overpower) + er * overpower).clamp(0.0, 255.0) as u8;
            px[1] = (px[1] as f32 * (1.0 - overpower) + eg * overpower).clamp(0.0, 255.0) as u8;
            px[2] = (px[2] as f32 * (1.0 - overpower) + eb * overpower).clamp(0.0, 255.0) as u8;
        }
        for arc in arcs {
            draw_tray_arc(&mut buf, w, h, arc, core_r);
        }
        frames.push(buf);
    }
    frames
}

/// v1.2.24: background thread that animates rapid electric blue-white sparks on the tray icon whenever the hive is
/// buzzing, and parks on a Condvar with 0 % CPU whenever idle.
fn spawn_tray_spark_loop(app: AppHandle) {
    let (w, h, base) = match app.default_window_icon() {
        Some(ic) => (ic.width(), ic.height(), ic.rgba().to_vec()),
        None => return,
    };
    let raw_frames = build_tray_spark_frames(&base, w, h);
    if raw_frames.len() < 2 {
        return;
    }
    let frames: Vec<tauri::image::Image<'static>> = raw_frames
        .into_iter()
        .map(|rgba| tauri::image::Image::new_owned(rgba, w, h))
        .collect();
    std::thread::spawn(move || {
        let mut rng: u64 = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x5EED_1224)
            ^ 0x9E37_79B9_7F4A_7C15;
        let mut next_u64 = || {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            rng
        };
        let mut showing_idle = true;
        let mut last_idx = 0usize;
        let set_frame = |idx: usize| {
            if let Some(tray) = app.tray_by_id("hivemind-tray") {
                let _ = tray.set_icon(Some(frames[idx].clone()));
            }
        };
        loop {
            let shell = app.state::<Shell>();
            if shell.tray_spark_stop.load(Ordering::SeqCst) {
                break;
            }
            if !shell.tray_busy.load(Ordering::SeqCst) {
                if !showing_idle {
                    set_frame(0);
                    showing_idle = true;
                }
                if let Ok(guard) = shell.tray_spark_cv.0.lock() {
                    if !shell.tray_busy.load(Ordering::SeqCst) && !shell.tray_spark_stop.load(Ordering::SeqCst) {
                        drop(shell.tray_spark_cv.1.wait(guard));
                    }
                }
                continue;
            }
            // Fast electrical spark burst: 2-3 rapid frames (50-90 ms) with an occasional 45 ms gap, then a short rest
            let burst_len = 2 + (next_u64() % 2) as usize;
            for step in 0..burst_len {
                if !shell.tray_busy.load(Ordering::SeqCst) || shell.tray_spark_stop.load(Ordering::SeqCst) {
                    break;
                }
                let mut idx = 1 + (next_u64() as usize % (frames.len() - 1));
                if idx == last_idx && frames.len() > 2 {
                    idx = 1 + (idx % (frames.len() - 1));
                }
                last_idx = idx;
                set_frame(idx);
                showing_idle = false;
                let hold_ms = 55 + (next_u64() % 40);
                if let Ok(guard) = shell.tray_spark_cv.0.lock() {
                    drop(shell.tray_spark_cv.1.wait_timeout(guard, Duration::from_millis(hold_ms)));
                }
                if step + 1 < burst_len && (next_u64() % 3 == 0) && shell.tray_busy.load(Ordering::SeqCst) {
                    set_frame(0);
                    showing_idle = true;
                    if let Ok(guard) = shell.tray_spark_cv.0.lock() {
                        drop(shell.tray_spark_cv.1.wait_timeout(guard, Duration::from_millis(45)));
                    }
                }
            }
            if !shell.tray_busy.load(Ordering::SeqCst) || shell.tray_spark_stop.load(Ordering::SeqCst) {
                continue;
            }
            set_frame(0);
            showing_idle = true;
            let rest_ms = 160 + (next_u64() % 220);
            if let Ok(guard) = shell.tray_spark_cv.0.lock() {
                drop(shell.tray_spark_cv.1.wait_timeout(guard, Duration::from_millis(rest_ms)));
            };
        }
        if !showing_idle {
            set_frame(0);
        }
    });
}

// ==== Window state — remembered places, checked against the connected monitors ====

const WINDOW_STATE_FILE: &str = "window_state.json";
/// A restored window must overlap a connected monitor by at least this much (physical px).
const MIN_VISIBLE_W: i64 = 120;
const MIN_VISIBLE_H: i64 = 80;

fn tracked_window(label: &str) -> bool {
    label == "main" || label.starts_with("popout-")
}

fn load_window_states() -> HashMap<String, WinState> {
    let mut map = HashMap::new();
    let Some(serde_json::Value::Object(obj)) = data_dir().and_then(|d| read_json(&d.join(WINDOW_STATE_FILE))) else {
        return map;
    };
    for (label, v) in obj {
        if !tracked_window(&label) || label.len() > 64 {
            continue;
        }
        if let Ok(st) = serde_json::from_value::<WinState>(v) {
            map.insert(label, st);
        }
    }
    map
}

/// Atomic write (tmp file + rename) of the in-memory bounds map.
fn save_window_states(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let Some(json) = shell.window_states.lock().ok().and_then(|m| serde_json::to_string_pretty(&*m).ok()) else { return };
    let Some(dir) = data_dir() else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let tmp = dir.join(format!("{WINDOW_STATE_FILE}.tmp"));
    if std::fs::write(&tmp, json.as_bytes()).is_ok() && std::fs::rename(&tmp, dir.join(WINDOW_STATE_FILE)).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Moved / Resized: remember the normal bounds (ignored while minimized; maximized keeps the last normal bounds).
fn record_window_state(window: &tauri::Window) {
    // a full-screen video must not become the remembered window size
    if window.is_minimized().unwrap_or(true) || !window.is_visible().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let Some(shell) = window.try_state::<Shell>() else { return };
    let maximized = window.is_maximized().unwrap_or(false);
    let Ok(mut map) = shell.window_states.lock() else { return };
    let entry = map.entry(window.label().to_string()).or_default();
    entry.maximized = maximized;
    if maximized {
        return;
    }
    if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
        if size.width > 0 && size.height > 0 {
            entry.x = pos.x;
            entry.y = pos.y;
            entry.width = size.width;
            entry.height = size.height;
        }
    }
}

/// True when the saved rect is usable on one of the connected monitors (enough of it visible, not smaller than the
/// window's minimum size, not larger than that monitor).
fn bounds_fit(st: &WinState, monitors: &[tauri::Monitor], min_w: f64, min_h: f64) -> bool {
    let rects: Vec<MonitorRect> = monitors
        .iter()
        .map(|m| MonitorRect { x: m.position().x, y: m.position().y, width: m.size().width, height: m.size().height, scale: m.scale_factor() })
        .collect();
    rect_fits(st, &rects, min_w, min_h)
}

/// One connected monitor in physical pixels (pure stand-in for tauri::Monitor, unit-testable).
#[derive(Clone, Copy, Debug)]
struct MonitorRect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
}

/// Pure core of bounds_fit. i64 math throughout: negative coordinates (monitors left of / above the primary), the
/// -32000 minimized sentinel and u32::MAX sizes from a hand-edited window_state.json never overflow. A non-finite or
/// non-positive scale factor (bad driver report) counts as 1.0.
fn rect_fits(st: &WinState, monitors: &[MonitorRect], min_w: f64, min_h: f64) -> bool {
    if st.width == 0 || st.height == 0 {
        return false;
    }
    let (x0, y0) = (i64::from(st.x), i64::from(st.y));
    let (x1, y1) = (x0 + i64::from(st.width), y0 + i64::from(st.height));
    monitors.iter().any(|m| {
        let scale = if m.scale.is_finite() && m.scale > 0.0 { m.scale } else { 1.0 };
        let (mx0, my0) = (i64::from(m.x), i64::from(m.y));
        let (mx1, my1) = (mx0 + i64::from(m.width), my0 + i64::from(m.height));
        let overlap_w = x1.min(mx1) - x0.max(mx0);
        let overlap_h = y1.min(my1) - y0.max(my0);
        overlap_w >= MIN_VISIBLE_W
            && overlap_h >= MIN_VISIBLE_H
            && st.width <= m.width
            && st.height <= m.height
            && f64::from(st.width) + 2.0 >= min_w * scale
            && f64::from(st.height) + 2.0 >= min_h * scale
    })
}

/// Apply saved bounds (validated against available_monitors) + maximized state to a freshly built, hidden window.
fn restore_window_state(app: &AppHandle, win: &WebviewWindow, min_w: f64, min_h: f64) {
    let Some(st) = app.state::<Shell>().window_states.lock().ok().and_then(|m| m.get(win.label()).copied()) else {
        return;
    };
    let monitors = win.available_monitors().unwrap_or_default();
    if bounds_fit(&st, &monitors, min_w, min_h) {
        let _ = win.set_position(PhysicalPosition::new(st.x, st.y));
        let _ = win.set_size(PhysicalSize::new(st.width, st.height));
    }
    if st.maximized {
        let _ = win.maximize();
    }
}

// ==== Start with Windows ====

#[cfg(windows)]
mod autostart {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE_NAME: &str = "HivemindDesktop";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn set(enabled: bool) -> Result<bool, String> {
        let key_name = wide(RUN_KEY);
        let value_name = wide(VALUE_NAME);
        let mut key = HKEY::default();
        // SAFETY: NUL-terminated UTF-16 buffers outlive every call; the key handle is closed before returning.
        unsafe {
            let rc = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(key_name.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE | KEY_QUERY_VALUE,
                None,
                &mut key,
                None,
            );
            if rc != ERROR_SUCCESS {
                return Err(format!("cannot open the Run key (error {})", rc.0));
            }
            let result = if enabled {
                match std::env::current_exe() {
                    Ok(exe) => {
                        let data = wide(&format!("\"{}\"", exe.display()));
                        let bytes: Vec<u8> = data.iter().flat_map(|w| w.to_le_bytes()).collect();
                        let rc = RegSetValueExW(key, PCWSTR(value_name.as_ptr()), None, REG_SZ, Some(&bytes));
                        if rc == ERROR_SUCCESS { Ok(true) } else { Err(format!("cannot write the Run value (error {})", rc.0)) }
                    }
                    Err(e) => Err(format!("cannot resolve the executable path: {e}")),
                }
            } else {
                let rc = RegDeleteValueW(key, PCWSTR(value_name.as_ptr()));
                if rc == ERROR_SUCCESS || rc == ERROR_FILE_NOT_FOUND { Ok(false) } else { Err(format!("cannot remove the Run value (error {})", rc.0)) }
            };
            let _ = RegCloseKey(key);
            result
        }
    }

    pub fn get() -> bool {
        let key_name = wide(RUN_KEY);
        let value_name = wide(VALUE_NAME);
        let mut key = HKEY::default();
        // SAFETY: as above; only the value's existence is queried (no data buffer).
        unsafe {
            if RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(key_name.as_ptr()), None, KEY_QUERY_VALUE, &mut key) != ERROR_SUCCESS {
                return false;
            }
            let found = RegQueryValueExW(key, PCWSTR(value_name.as_ptr()), None, None, None, None) == ERROR_SUCCESS;
            let _ = RegCloseKey(key);
            found
        }
    }
}

#[cfg(not(windows))]
mod autostart {
    pub fn set(_enabled: bool) -> Result<bool, String> {
        Ok(false)
    }
    pub fn get() -> bool {
        false
    }
}

// ==== Backdrop and toast ====

/// DwmSetWindowAttribute(DWMWA_SYSTEMBACKDROP_TYPE); false when unsupported (Windows 10 / pre-22H2) or on error.
#[cfg(windows)]
fn set_backdrop(window: &tauri::Window, kind: i32) -> bool {
    use windows::Win32::Graphics::Dwm::{DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_SYSTEMBACKDROP_TYPE};
    use windows::Win32::UI::Controls::MARGINS;
    let Ok(hwnd) = window.hwnd() else { return false };
    let value: i32 = kind;
    // Mica / Acrylic only show through a frameless window when the DWM frame covers the whole client area
    // (MARGINS -1 = "sheet of glass"); "none" (and any failure) puts the margins back to 0.
    let glass = MARGINS { cxLeftWidth: -1, cxRightWidth: -1, cyTopHeight: -1, cyBottomHeight: -1 };
    let solid = MARGINS { cxLeftWidth: 0, cxRightWidth: 0, cyTopHeight: 0, cyBottomHeight: 0 };
    // SAFETY: `value` / the MARGINS are live stack values for the duration of each call; hwnd belongs to this window.
    unsafe {
        if kind == 1 {
            let ok = DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &value as *const i32 as *const _, std::mem::size_of::<i32>() as u32).is_ok();
            let _ = DwmExtendFrameIntoClientArea(hwnd, &solid);
            return ok;
        }
        if DwmExtendFrameIntoClientArea(hwnd, &glass).is_err() {
            return false;
        }
        let ok = DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &value as *const i32 as *const _, std::mem::size_of::<i32>() as u32).is_ok();
        if !ok {
            // Windows 10 / pre-22H2: no backdrop -> undo the frame extension so the solid look stays untouched.
            let _ = DwmExtendFrameIntoClientArea(hwnd, &solid);
        }
        ok
    }
}

#[cfg(not(windows))]
fn set_backdrop(_window: &tauri::Window, _kind: i32) -> bool {
    false
}

/// Strip control characters, cap the length (in chars) and XML-escape.
fn clean_text(s: &str, max: usize) -> String {
    let mut out = String::new();
    for c in s.chars().map(|c| if c.is_control() { ' ' } else { c }).take(max) {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(c),
        }
    }
    out.trim().to_string()
}

/// WinRT toast (ToastGeneric, two text lines). `title` / `body` must already be XML-escaped.
#[cfg(windows)]
fn show_toast(aumid: &str, title: &str, body: &str) -> bool {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    let xml = format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>",
        if title.is_empty() { "Hivemind Desktop" } else { title },
        body
    );
    let run = || -> windows::core::Result<()> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml.as_str()))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(aumid))?.Show(&toast)
    };
    run().is_ok()
}

#[cfg(not(windows))]
fn show_toast(_aumid: &str, _title: &str, _body: &str) -> bool {
    false
}

// ==== Reveal — cloak, picture of the window, honeycomb window, splash placement ====

/// Opt-in diagnostics (HIVEMIND_REVEAL_TRACE=1): one line per reveal step appended to `<data dir>/reveal_trace.log`.
/// Text only - the captured frame itself never touches the disk.
fn reveal_trace(line: &str) {
    if std::env::var("HIVEMIND_REVEAL_TRACE").map(|v| v.trim() != "1").unwrap_or(true) {
        return;
    }
    let Some(dir) = data_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("reveal_trace.log")) {
        let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        let _ = writeln!(f, "{ms} {line}");
    }
}

/// DWMWA_CLOAK on / off: a cloaked, shown window is composed by DWM (WebView2 keeps painting) but never displayed.
#[cfg(windows)]
fn set_cloak(win: &tauri::Window, on: bool) -> bool {
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
    let Ok(hwnd) = win.hwnd() else { return false };
    let value: i32 = i32::from(on); // BOOL
    // SAFETY: `value` is a live stack BOOL for the duration of the call; hwnd belongs to this window.
    unsafe { DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, &value as *const i32 as *const _, std::mem::size_of::<i32>() as u32).is_ok() }
}
#[cfg(not(windows))]
fn set_cloak(_win: &tauri::Window, _on: bool) -> bool {
    false
}

/// DWMWA_CLOAKED (0 = visible to the user) - trace only.
#[cfg(windows)]
fn cloaked_state(win: &tauri::Window) -> i32 {
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    let Ok(hwnd) = win.hwnd() else { return -1 };
    let mut value: u32 = 0;
    // SAFETY: `value` is a live, correctly sized out-parameter; hwnd belongs to this window.
    match unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut value as *mut u32 as *mut _, std::mem::size_of::<u32>() as u32) } {
        Ok(()) => value as i32,
        Err(_) => -1,
    }
}
#[cfg(not(windows))]
fn cloaked_state(_win: &tauri::Window) -> i32 {
    -1
}

/// ICoreWebView2::CapturePreview(PNG) of the live page into an in-memory IStream (SHCreateMemStream) -> PNG bytes.
/// None on any error, an empty / non-PNG result or a timeout.
#[cfg(windows)]
fn capture_preview_png(view: &tauri::Webview, timeout: Duration) -> Option<Vec<u8>> {
    let (tx, rx) = mpsc::channel::<Option<Vec<u8>>>();
    let queued = view.with_webview(move |wv| {
        use webview2_com::CapturePreviewCompletedHandler;
        use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
        use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
        use windows::Win32::UI::Shell::SHCreateMemStream;
        fn read_all(stream: &IStream) -> Option<Vec<u8>> {
            let mut out = Vec::new();
            let mut buf = vec![0u8; 256 * 1024];
            // SAFETY: `buf` outlives every Read call and its length is passed as the byte count.
            unsafe {
                stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
                loop {
                    let mut n = 0u32;
                    let hr = stream.Read(buf.as_mut_ptr() as *mut _, buf.len() as u32, Some(&mut n));
                    if hr.is_err() || n == 0 {
                        break;
                    }
                    out.extend_from_slice(&buf[..n as usize]);
                }
            }
            (!out.is_empty()).then_some(out)
        }
        // SAFETY: COM calls on the UI thread that owns the WebView2 controller; the stream stays alive inside the
        // completion handler until WebView2 has written the PNG into it.
        unsafe {
            let Ok(core) = wv.controller().CoreWebView2() else {
                let _ = tx.send(None);
                return;
            };
            let Some(stream) = SHCreateMemStream(None) else {
                let _ = tx.send(None);
                return;
            };
            let keep = stream.clone();
            let done = tx.clone();
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |hr| {
                let _ = done.send(hr.ok().and_then(|_| read_all(&keep)));
                Ok(())
            }));
            if core.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler).is_err() {
                let _ = tx.send(None);
            }
        }
    });
    if queued.is_err() {
        return None;
    }
    rx.recv_timeout(timeout).ok().flatten().filter(|b| b.len() > 64 && b.starts_with(b"\x89PNG\r\n\x1a\n"))
}
#[cfg(not(windows))]
fn capture_preview_png(_view: &tauri::Webview, _timeout: Duration) -> Option<Vec<u8>> {
    None
}

/// The temporary transparent jigsaw window at the exact client bounds of `main` (physical px). Never topmost, so the
/// always-on-top splash stays above it; created after `main` was shown, so it sits directly over `main`.
fn spawn_reveal(app: &AppHandle, main: &tauri::Window) -> Option<WebviewWindow> {
    let pos = main.inner_position().ok()?;
    let size = main.inner_size().ok()?;
    if size.width < 64 || size.height < 64 {
        return None;
    }
    let win = WebviewWindowBuilder::new(app, "reveal", WebviewUrl::App("reveal.html".into()))
        .additional_browser_args(webview_args())
        .title("Hivemind Desktop Reveal")
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .focused(false)
        .visible(false)
        .build()
        .ok()?;
    let _ = win.set_position(PhysicalPosition::new(pos.x, pos.y));
    let _ = win.set_size(PhysicalSize::new(size.width, size.height));
    let _ = win.show();
    raise_without_activation(&win);
    reveal_trace(&format!("reveal window at {},{} {}x{}", pos.x, pos.y, size.width, size.height));
    Some(win)
}

/// Put the reveal window at the top of the normal (non-topmost) z-order - directly above `main`, still below the
/// always-on-top splash - without taking the focus.
#[cfg(windows)]
fn raise_without_activation(win: &WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE};
    let Ok(hwnd) = win.hwnd() else { return };
    // SAFETY: plain z-order change of our own top-level window.
    let _ = unsafe { SetWindowPos(hwnd, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) };
}
#[cfg(not(windows))]
fn raise_without_activation(_win: &WebviewWindow) {}

/// Physical hit-test rectangle (min_x, min_y, max_x, max_y) of the splash `.mute` button
/// (`left: calc(50% + 192px); top: calc(50% + 228px); width: 22px; height: 22px` in web/splash.html),
/// padded by 6 CSS px so hovering/clicking the mute button works cleanly while the rest of the splash stays click-through.
fn splash_mute_hit_rect(ox: i32, oy: i32, width: u32, height: u32, scale: f64) -> (i32, i32, i32, i32) {
    let sf = if scale.is_finite() && scale > 0.25 && scale <= 5.0 { scale } else { 1.0 };
    let pad = 6.0;
    let min_x = ox + (f64::from(width) * 0.5 + (192.0 - pad) * sf).floor() as i32;
    let min_y = oy + (f64::from(height) * 0.5 + (228.0 - pad) * sf).floor() as i32;
    let max_x = ox + (f64::from(width) * 0.5 + (192.0 + 22.0 + pad) * sf).ceil() as i32;
    let max_y = oy + (f64::from(height) * 0.5 + (228.0 + 22.0 + pad) * sf).ceil() as i32;
    (min_x, min_y, max_x, max_y)
}

/// Polls cursor position ONLY while the temporary startup splash window exists, turning click-through off
/// while the cursor hovers over `#mute` so clicking it mutes the hive buzzing immediately (and back on everywhere else).
#[cfg(windows)]
fn spawn_splash_mute_hit_watcher(app: AppHandle, rect: (i32, i32, i32, i32)) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let _ = std::thread::Builder::new().name("splash-mute-hit".into()).spawn(move || {
        let mut last_over = false;
        loop {
            if app.state::<Shell>().exiting.load(Ordering::SeqCst) {
                break;
            }
            if app.state::<Shell>().status.lock().ok().is_some_and(|s| s.error.is_some()) {
                break; // fail() already disabled click-through for the Quit button
            }
            let Some(splash) = app.get_webview_window("splash") else {
                break;
            };
            let mut pt = POINT::default();
            // SAFETY: plain read-only Win32 cursor query into stack-owned POINT.
            let over = unsafe { GetCursorPos(&mut pt) }.is_ok()
                && pt.x >= rect.0
                && pt.x <= rect.2
                && pt.y >= rect.1
                && pt.y <= rect.3;
            if over != last_over {
                last_over = over;
                let ignore = !over;
                let _ = splash.set_ignore_cursor_events(ignore);
            }
            std::thread::sleep(Duration::from_millis(16));
        }
    });
}
#[cfg(not(windows))]
fn spawn_splash_mute_hit_watcher(_app: AppHandle, _rect: (i32, i32, i32, i32)) {}

/// v1.2.17: size the transparent splash to the WHOLE primary monitor (falling back to the monitor it opened on), at
/// the monitor's physical position + size, so bees fly in from the real outer screen edges and the glow never meets a
/// window border. The page keeps the 494 px hive at its native size, centered (only the invisible canvas grows).
/// The splash is click-through everywhere except over the `#mute` button (and fail() disables click-through for Quit).
fn fit_splash_to_monitor(splash: &WebviewWindow) {
    let monitor = match splash.primary_monitor() {
        Ok(Some(mon)) => Some(mon),
        _ => splash.current_monitor().ok().flatten(),
    };
    let mut hit = None;
    if let Some(mon) = monitor {
        let pos = mon.position();
        let size = mon.size();
        let _ = splash.set_position(PhysicalPosition::new(pos.x, pos.y));
        let _ = splash.set_size(PhysicalSize::new(size.width, size.height));
        hit = Some(splash_mute_hit_rect(pos.x, pos.y, size.width, size.height, mon.scale_factor()));
    }
    let _ = splash.set_ignore_cursor_events(true);
    if let Some(rect) = hit {
        spawn_splash_mute_hit_watcher(splash.app_handle().clone(), rect);
    }
}

// ==== Reveal — start it, and end it exactly once ====
/// Uncloak `main` (exactly once), let DWM present it, then destroy the reveal window. Safe from any thread / path.
fn finish_reveal(app: &AppHandle) {
    let shell = app.state::<Shell>();
    if let Ok(mut g) = shell.reveal_frame.lock() {
        *g = None; // never keep the captured pixels around
    }
    // Several paths may end the reveal: its own page, the safety limit or an error. Only the first one gets past this line.
    if shell.revealed.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(main) = app.get_window("main") {
        let _ = main.show();
        let uncloaked = set_cloak(&main, false);
        // v1.2.16: re-announce `main` to Explorer uncloaked (still hidden under the reveal window / splash).
        #[cfg(windows)]
        if let Ok(hwnd) = main.hwnd() {
            reannounce_uncloaked(hwnd);
        }
        ensure_taskbar_presence(&main);
        reveal_trace(&format!("main uncloaked={uncloaked} DWMWA_CLOAKED={}", cloaked_state(&main)));
    }
    if app.get_webview_window("reveal").is_some() {
        std::thread::sleep(REVEAL_UNCLOAK_SETTLE);
        if let Some(reveal) = app.get_webview_window("reveal") {
            let _ = reveal.destroy();
        }
    }
}

/// Cloaked `main` is painted -> capture it and start the jigsaw. false = no reveal (the caller uncloaks at once).
fn start_jigsaw(app: &AppHandle, main: &tauri::Window) -> bool {
    let t = Instant::now();
    let Some(png) = app.get_webview("main").and_then(|view| capture_preview_png(&view, CAPTURE_TIMEOUT)) else {
        reveal_trace(&format!("CapturePreview failed / timed out after {} ms", t.elapsed().as_millis()));
        return false;
    };
    reveal_trace(&format!("CapturePreview PNG {} bytes in {} ms (DWMWA_CLOAKED={})", png.len(), t.elapsed().as_millis(), cloaked_state(main)));
    if let Ok(mut g) = app.state::<Shell>().reveal_frame.lock() {
        *g = Some(png);
    }
    spawn_reveal(app, main).is_some()
}

// ==== Boot — errors, the splash, quiet test copies and the server start ====

fn fail(app: &AppHandle, msg: String) {
    if let Some(shell) = app.try_state::<Shell>() {
        shell.update(|s| {
            s.error = Some(msg.clone());
            s.text = "Hivemind Desktop could not start".into();
        });
    }
    // v1.3.30: a handoff child has no splash of its own. Tell the old splash to step aside, then show the error here
    // (Quit button) so a failed new version is never an invisible process.
    if let Some(h) = handoff_args() {
        #[cfg(windows)]
        {
            let _ = handoff::signal(&h.token, handoff::Signal::Failed);
            let _ = handoff::wait_pid_exit(h.old_pid, HANDOFF_OLD_EXIT_TIMEOUT);
        }
        let _ = h;
        if app.get_webview_window("splash").is_none() {
            create_splash(app);
        }
    }
    // v2.0.0 Beta.2: macOS/Linux boot without a splash; a boot error still needs a visible window with Quit.
    #[cfg(not(windows))]
    if app.get_webview_window("splash").is_none() {
        create_splash(app);
    }
    if let Some(splash) = app.get_webview_window("splash") {
        // v1.2.17: the full-monitor splash is click-through while booting; make it clickable again for the Quit button.
        let _ = splash.set_ignore_cursor_events(false);
        let _ = splash.show();
    }
}

/// The transparent full-monitor splash (setup, or a handoff child that must show an error).
fn create_splash(app: &AppHandle) {
    if let Some(splash_cfg) = app.config().app.windows.iter().find(|w| w.label == "splash").cloned() {
        if let Ok(builder) = WebviewWindowBuilder::from_config(app, &splash_cfg) {
            if let Ok(splash) = builder.additional_browser_args(webview_args()).build() {
                fit_splash_to_monitor(&splash);
            }
        }
    }
}

/// True when launched as an automated test copy: opens strictly behind all other windows and never steals focus.
fn test_background_mode() -> bool {
    std::env::var("HMD_TEST_BACKGROUND").ok().as_deref() == Some("1")
}

/// v1.3.30: `--seamless-handoff <token> <old pid>` of this process (parsed once in run()).
static HANDOFF: OnceLock<Option<handoff::HandoffArgs>> = OnceLock::new();
fn handoff_args() -> Option<&'static handoff::HandoffArgs> {
    HANDOFF.get().and_then(Option::as_ref)
}

#[cfg(windows)]
fn show_window_background(window: &tauri::Window) {
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE,
    };
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(hwnd) = win.hwnd() {
            // SAFETY: Win32 show without activation + push behind active windows.
            unsafe {
                let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                let _ = SetWindowPos(hwnd, Some(HWND_BOTTOM), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }
    });
}
#[cfg(not(windows))]
fn show_window_background(window: &tauri::Window) {
    let _ = window.show();
}

fn boot_background(app: &AppHandle, main: &tauri::Window, painted_rx: mpsc::Receiver<bool>) {
    // Automated test copy: show strictly behind other windows, no splash, no focus steal.
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
    show_window_background(main);
    let _ = painted_rx.recv_timeout(PAINT_TIMEOUT);
    app.state::<Shell>().revealed.store(true, Ordering::SeqCst);
}

/// Spawn the Node server on a fresh port + token and wait for /api/health (step `step` of the honest bar).
/// None = boot cannot continue (fail() already showed why, or the app is exiting).
fn start_backend(app: &AppHandle, node: &Path, entry: &Path, step: BootStep, path: BootPath) -> Option<(u16, String)> {
    let shell = app.state::<Shell>();
    let t0 = Instant::now();
    let port = pick_port();
    let token = random_token();
    if let Ok(mut g) = shell.endpoint.lock() {
        *g = Some((port, token.clone()));
    }
    let label = if step == BootStep::Launch { "Starting Queen Bee & CLI bridge..." } else { "Starting app..." };
    shell.step(step, path, 0.05, label);
    match spawn_backend(node, entry, port, &token) {
        Ok(child) => {
            if let Ok(mut g) = shell.backend.lock() {
                *g = Some(child);
            }
        }
        Err(e) => {
            fail(app, format!("Could not start Node.js: {e}"));
            return None;
        }
    }
    // v1.2.26 audit R4: the app began exiting (tray Exit) while the backend was being spawned: its Exit handler may have
    // run before the child was stored, so reap it here instead of leaving an orphan node.exe on the port.
    if shell.exiting.load(Ordering::SeqCst) {
        kill_backend(app);
        return None;
    }
    // Poll /api/health until the server answers (or dies / times out).
    loop {
        if shell.exiting.load(Ordering::SeqCst) {
            kill_backend(app);
            return None;
        }
        if health_ok(port) {
            return Some((port, token));
        }
        let exited = shell
            .backend
            .lock()
            .ok()
            .and_then(|mut g| g.as_mut().and_then(|c| c.try_wait().ok().flatten()));
        if let Some(code) = exited {
            fail(app, format!("The local server exited ({code}). Log: {}", log_path().display()));
            return None;
        }
        if t0.elapsed() > HEALTH_TIMEOUT {
            kill_backend(app);
            fail(app, format!("The local server did not answer within {} s. Log: {}", HEALTH_TIMEOUT.as_secs(), log_path().display()));
            return None;
        }
        let text = if step == BootStep::Launch { "Waking the hive..." } else { "Starting app..." };
        shell.step(step, path, 0.05 + boot_progress::wait_sub(t0.elapsed(), Duration::from_millis(1500)), text);
        std::thread::sleep(Duration::from_millis(250));
    }
}

// ==== Update check and seamless hand-over (STU-02) ====
/// Result of the splash update gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Gate {
    /// Open the current version (up to date, offline, check off / failed, or an update that could not start).
    Continue,
    /// This process is done (it quit for the legacy helper, handed off, or shows an error).
    Exited,
    /// The backend was stopped for a seamless install that did not happen: start it again and open this version.
    RestartBackend,
}

/// v1.3.15 Discord-style update gate inside the splash, BEFORE `main` exists; v1.3.30 honest steps 2-4 + seamless handoff.
fn update_gate(app: &AppHandle, port: u16, token: &str, path: &mut BootPath) -> Gate {
    let shell = app.state::<Shell>();
    shell.step(BootStep::Checking, *path, 0.1, &format!("{}...", boot_progress::label(BootStep::Checking)));
    let deadline = Instant::now() + Duration::from_secs(180);
    loop {
        if shell.exiting.load(Ordering::SeqCst) {
            kill_backend(app);
            return Gate::Exited;
        }
        let Some(resp) = boot_update_status(port, token) else {
            *path = BootPath::NoUpdate;
            return Gate::Continue;
        };
        match resp.state.as_str() {
            "updating" => {
                *path = BootPath::Update;
                let (msg, step, sub) = splash_update_step(&resp);
                shell.step(step, *path, sub, &msg);
                if Instant::now() >= deadline {
                    *path = BootPath::NoUpdate;
                    return Gate::Continue;
                }
                std::thread::sleep(Duration::from_millis(160)); // server-side download progress poll
            }
            "staged" => {
                *path = BootPath::Update;
                return seamless_install(app, &resp);
            }
            "restarting" => {
                // Legacy helper path (a non-seamless install is already waiting for this process to exit).
                shell.step(BootStep::Installing, *path, 0.5, &format!("Installing update{}...", version_tag(&resp)));
                shell.exiting.store(true, Ordering::SeqCst);
                kill_backend(app);
                app.exit(0);
                return Gate::Exited;
            }
            _ => {
                *path = BootPath::NoUpdate;
                return Gate::Continue;
            }
        }
    }
}

/// v1.3.30 seamless single-splash install (see handoff.rs): stop the server, re-verify, rename the running exe aside,
/// run the installer silently, then hand off to the new version - all while this splash stays open.
#[cfg(windows)]
fn seamless_install(app: &AppHandle, resp: &BootUpdateResp) -> Gate {
    let shell = app.state::<Shell>();
    let tag = version_tag(resp);
    let say = |sub: f32, text: &str| shell.step(BootStep::Installing, BootPath::Update, sub, text);
    say(0.02, &format!("Preparing update{tag}..."));
    let installer = resp.installer.as_deref().filter(|s| !s.is_empty()).map(PathBuf::from);
    let expected = resp.sha256.clone().unwrap_or_default();
    let (Some(installer), Some(root), Ok(exe)) = (installer, data_dir().map(|d| d.join("updates")), std::env::current_exe()) else {
        return Gate::Continue; // the server still runs: simply open this version
    };
    if !handoff::staged_installer_ok(&installer, &root) {
        return Gate::Continue;
    }
    // 1. Stop the local server: frees the port for the new version and its hold on the install folder.
    say(0.06, &format!("Installing update{tag}..."));
    kill_backend(app);
    let stage_dir = installer.parent().map(Path::to_path_buf);
    let drop_stage = || {
        if let Some(d) = &stage_dir {
            let _ = std::fs::remove_dir_all(d);
        }
    };
    // 2. Re-verify the pinned SHA-256 right before running it.
    let sum_ok = handoff::sha256_file(&installer).map(|s| handoff::sha256_matches(&s, &expected)).unwrap_or(false);
    if !sum_ok {
        drop_stage();
        return Gate::RestartBackend;
    }
    // 3. Rename the running exe aside so the installer can place the new one while this splash stays alive.
    let pid = std::process::id();
    let Ok(aside) = handoff::rename_aside(&exe, pid) else {
        drop_stage();
        return Gate::RestartBackend;
    };
    // 4. Silent install (/HMDHANDOFF: the installer skips killing this still-running splash).
    say(0.12, &format!("Installing update{tag}..."));
    let code = run_installer_silently(&installer, |t| say(0.12 + 0.78 * boot_progress::wait_sub(t, Duration::from_secs(6)), &format!("Installing update{tag}...")));
    drop_stage();
    // v2.5.1: only exit code 0 AND a complete new exe counts; anything else is moved away so ours can come back.
    let plan = handoff::plan_after_install(code, handoff::replacement_exe_ok(&exe));
    let rollback = |why: &str| {
        if let Err(e) = handoff::quarantine_partial(&exe, &aside) {
            eprintln!("[updater] {why}: could not quarantine partial replacement: {e}");
        }
        match handoff::restore_aside(&exe, &aside) {
            Ok(true) => {}
            Ok(false) => eprintln!("[updater] {why}: restore_aside skipped because replacement exe is still in place"),
            Err(e) => eprintln!("[updater] {why}: restore_aside failed: {e}"),
        }
    };
    match plan {
        handoff::AfterInstall::RestoreAndContinue => {
            rollback("install did not complete cleanly");
            Gate::RestartBackend
        }
        handoff::AfterInstall::Handoff => {
            say(1.0, &format!("Starting Hivemind{tag}..."));
            let gate = handoff_to_new_version(app, &exe, &tag);
            if gate == Gate::RestartBackend {
                // The new version never came up, not even on its clean relaunch: this version comes back.
                rollback("new version failed to start");
                if another_instance_running() {
                    close_splash_and_exit(app, false); // someone else took the lock meanwhile: never run twice
                    return Gate::Exited;
                }
            }
            gate
        }
    }
}
#[cfg(not(windows))]
fn seamless_install(_app: &AppHandle, _resp: &BootUpdateResp) -> Gate {
    Gate::Continue // the server only stages Windows installers
}

/// Run the staged installer hidden and wait for it (event-driven, bounded by INSTALL_TIMEOUT). Exit code, or None.
#[cfg(windows)]
fn run_installer_silently(installer: &Path, mut tick: impl FnMut(Duration)) -> Option<i32> {
    use std::os::windows::process::CommandExt;
    let mut cmd = Command::new(installer);
    cmd.args(["/S", handoff::INSTALLER_HANDOFF_SWITCH])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    if let Some(dir) = installer.parent() {
        cmd.current_dir(dir);
    }
    let mut child = cmd.spawn().ok()?;
    let t0 = Instant::now();
    while t0.elapsed() < INSTALL_TIMEOUT {
        if handoff::wait_child(&child, WAIT_SLICE) {
            return child.wait().ok().and_then(|s| s.code());
        }
        tick(t0.elapsed());
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}

/// Start the freshly installed exe in handoff mode and keep this splash up until it is ready (step 5/5). v2.5.1: a new
/// version that cannot start or dies before it is ready gets one clean relaunch (fresh token, still under this one
/// splash); when that fails too, `Gate::RestartBackend` tells the caller to roll back to this version.
#[cfg(windows)]
fn handoff_to_new_version(app: &AppHandle, exe: &Path, tag: &str) -> Gate {
    let shell = app.state::<Shell>();
    // The new version must be able to take the single-instance lock (the port was freed with the server).
    release_single_instance();
    for _ in 0..handoff::HANDOFF_ATTEMPTS {
        let token = random_token();
        let events = handoff::HandoffEvents::create(&token).ok();
        let mut cmd = Command::new(exe);
        if events.is_some() {
            cmd.args(handoff::handoff_cli_args(&token, std::process::id())).env(handoff::HANDOFF_ARGS_ENV, webview_args());
        }
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
        let Ok(child) = cmd.spawn() else { continue };
        handoff::allow_foreground(child.id());
        let Some(events) = events else {
            // No ready signal possible: the new version opens with its own splash.
            close_splash_and_exit(app, false);
            return Gate::Exited;
        };
        let t0 = Instant::now();
        let outcome = loop {
            let sub = boot_progress::wait_sub(t0.elapsed(), Duration::from_secs(4));
            shell.step(BootStep::Opening, BootPath::Update, sub, &format!("Opening Hivemind{tag}..."));
            if let Some(o) = events.wait(&child, WAIT_SLICE) {
                break o;
            }
            if t0.elapsed() >= HANDOFF_READY_TIMEOUT {
                break handoff::HandoffOutcome::TimedOut;
            }
        };
        match outcome {
            handoff::HandoffOutcome::Ready => close_splash_and_exit(app, true),
            // Failed: the new version shows its own error. TimedOut: it keeps booting and opens its window by itself.
            handoff::HandoffOutcome::Failed | handoff::HandoffOutcome::TimedOut => close_splash_and_exit(app, false),
            handoff::HandoffOutcome::ChildExited => continue, // it quit before it was ready
        }
        return Gate::Exited;
    }
    Gate::RestartBackend
}

/// Old splash, end of the handoff: 5/5 + fade (when the new window is ready), then this process exits.
#[cfg(windows)]
fn close_splash_and_exit(app: &AppHandle, ready: bool) {
    let shell = app.state::<Shell>();
    if ready {
        shell.step(BootStep::Opening, BootPath::Update, 1.0, "Ready");
        shell.update(|s| s.ready = true);
    }
    shell.update(|s| s.fade = true);
    std::thread::sleep(SPLASH_FADE); // the splash's own CSS fade-out
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
    shell.exiting.store(true, Ordering::SeqCst);
    app.exit(0);
}

// ==== The boot thread — from launch to the revealed window (STU-04) ====
fn boot(app: AppHandle) {
    let shell = app.state::<Shell>();
    let bg_test = test_background_mode();
    let handoff = handoff_args();
    // Steps 1-2 are the same on every path; a handoff child / test copy never runs the update gate (4 steps).
    let mut path = if bg_test || handoff.is_some() { BootPath::NoUpdate } else { BootPath::Unknown };
    shell.step(BootStep::Launch, path, 0.0, "Starting Queen Bee & CLI bridge...");

    // v1.3.30: one WebView2 browser process per user-data folder means one identical webview_args() across BOTH
    // processes of a handoff. If the new version's args differ, let the old splash finish first, then show our own.
    #[cfg(windows)]
    if let Some(h) = handoff {
        let parent_args = std::env::var(handoff::HANDOFF_ARGS_ENV).ok();
        if !handoff::webview_args_match(parent_args.as_deref(), webview_args()) {
            let _ = handoff::signal(&h.token, handoff::Signal::Ready);
            let _ = handoff::wait_pid_exit(h.old_pid, HANDOFF_OLD_EXIT_TIMEOUT);
            create_splash(&app);
        }
    }

    let Some(node) = find_node() else {
        return fail(&app, "Node.js 22+ was not found. Install Node.js (nodejs.org), then relaunch Hivemind Desktop.".into());
    };
    let Some(entry) = find_server_entry(&app) else {
        return fail(&app, "The local server (server/index.mjs) was not found next to Hivemind Desktop.".into());
    };
    let mut gate_on = !bg_test && handoff.is_none();
    let mut launch_step = BootStep::Launch;
    let (port, token) = loop {
        let Some((port, token)) = start_backend(&app, &node, &entry, launch_step, path) else { return };
        if !gate_on {
            break (port, token);
        }
        match update_gate(&app, port, &token, &mut path) {
            Gate::Continue => break (port, token),
            Gate::Exited => return,
            Gate::RestartBackend => {
                // The seamless install did not happen (checksum / rename / installer): open this version instead.
                gate_on = false;
                path = BootPath::NoUpdate;
                launch_step = BootStep::StartingApp;
            }
        }
    };
    shell.step(BootStep::StartingApp, path, 0.1, &format!("{}...", boot_progress::label(BootStep::StartingApp)));

    // v1.3.0: no artificial splash hold: main is created the instant the backend is ready.
    // Create the (hidden) main window straight at the authenticated local URL.
    let url = format!("http://127.0.0.1:{port}/#token={token}");
    let Ok(parsed) = url.parse() else { return fail(&app, "invalid local URL".into()) };
    let Some(mut cfg) = app.config().app.windows.iter().find(|w| w.label == "main").cloned() else {
        return fail(&app, "main window config missing".into());
    };
    cfg.url = WebviewUrl::External(parsed);
    cfg.visible = false;
    let (tx, rx) = mpsc::channel::<()>();
    let tx = Mutex::new(Some(tx));
    let (painted_tx, painted_rx) = mpsc::channel::<bool>();
    if let Ok(mut g) = shell.painted.lock() {
        *g = Some(painted_tx);
    }
    let builder = match WebviewWindowBuilder::from_config(&app, &cfg) {
        Ok(b) => if bg_test { b.focused(false) } else { b },
        Err(e) => return fail(&app, format!("main window: {e}")),
    };
    let main = match builder
        .additional_browser_args(webview_args())
        .initialization_script(REVEAL_INIT_JS)
        .on_navigation(move |u| is_app_url(u, port))
        .on_page_load(move |_w, payload| {
            if payload.event() == PageLoadEvent::Finished {
                if let Some(tx) = tx.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(());
                }
            }
        })
        .build()
    {
        Ok(w) => w,
        Err(e) => return fail(&app, format!("main window: {e}")),
    };
    grant_local_microphone(&main, port);
    native_browser::seed_clean_user_agent(&main);
    restore_resize_borders(&main);
    apply_first_frame_background(&main);
    install_alt_menu_guard(&main);
    let min_w = cfg.min_width.unwrap_or(1080.0);
    let min_h = cfg.min_height.unwrap_or(680.0);
    centered_resize::install_centered_resize(&main, min_w, min_h);
    restore_window_state(&app, &main, min_w, min_h);
    // From here on as a plain window: looking up a WebviewWindow finds nothing once the Browser page is a second webview.
    let main = AsRef::<tauri::Webview>::as_ref(&main).window();
    shell.step(BootStep::StartingApp, path, 0.4, "Starting app...");
    let _ = rx.recv_timeout(Duration::from_secs(10));
    shell.step(BootStep::Opening, path, 0.0, &format!("{}...", boot_progress::label(BootStep::Opening)));

    if bg_test {
        boot_background(&app, &main, painted_rx);
        return;
    }

    // v1.2.9 jigsaw: show `main` CLOAKED - WebView2 renders the real live DOM, DWM never displays it yet.
    let cloaked = set_cloak(&main, true);
    let _ = main.show();
    reveal_trace(&format!("main shown cloaked={cloaked} DWMWA_CLOAKED={}", cloaked_state(&main)));
    // app.js reports its first real render (sidebar, chats, panes, theme); never waits longer than PAINT_TIMEOUT.
    let motion = painted_rx.recv_timeout(PAINT_TIMEOUT);
    reveal_trace(&format!("main_painted {motion:?}"));
    shell.step(BootStep::Opening, path, 1.0, "Ready");
    shell.update(|s| s.ready = true);
    // v1.3.30 handoff child: the new window is painted -> the old splash fills 5/5, fades and exits.
    #[cfg(windows)]
    if let Some(h) = handoff {
        let _ = handoff::signal(&h.token, handoff::Signal::Ready);
    }
    // Honeycomb jigsaw handoff: the splash stays topmost while the real window assembles piece by piece behind it.
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.set_always_on_top(true);
    }
    let jigsaw = cloaked && motion == Ok(true) && start_jigsaw(&app, &main);
    if !jigsaw {
        finish_reveal(&app); // reduced motion / no cloak / no paint signal / capture failed: plain, instant show
    }
    let reveal_t0 = Instant::now();
    // Fade the splash out (no extra linger) while the pieces fly in behind it, then close it.
    if app.get_webview_window("splash").is_some() {
        shell.update(|s| s.fade = true);
        std::thread::sleep(SPLASH_FADE);
        if let Some(splash) = app.get_webview_window("splash") {
            let _ = splash.close();
        }
    }
    // v1.3.30 handoff child: the old splash (another process) is gone before we take the focus; then its renamed exe
    // is no longer locked and can be deleted right away.
    #[cfg(windows)]
    if let Some(h) = handoff {
        let _ = handoff::wait_pid_exit(h.old_pid, HANDOFF_OLD_EXIT_TIMEOUT);
        if let Ok(exe) = std::env::current_exe() {
            let _ = handoff::cleanup_leftovers(&exe);
        }
    }
    // Failsafe: `main` is uncloaked no later than REVEAL_FAILSAFE after the jigsaw started (normally long before).
    while !shell.revealed.load(Ordering::SeqCst) && reveal_t0.elapsed() < REVEAL_FAILSAFE {
        std::thread::sleep(Duration::from_millis(15));
    }
    finish_reveal(&app);
    // v1.2.16: the splash (until now the app's taskbar button) is gone: (re-)register `main` before focusing it.
    ensure_taskbar_presence(&main);
    let _ = main.set_focus();
}

// ==== Single instance — one app per data folder ====
/// Name of the per-session mutex that marks a running instance.
const SINGLE_INSTANCE_MUTEX: &str = r"Local\HivemindDesktopSingleInstance";

/// The mutex name for this process: exactly SINGLE_INSTANCE_MUTEX normally; with a HIVEMIND_DESKTOP_DATA_DIR override
/// it gets a short FNV-1a hash of that (lowercased) path appended, so a test instance on its own data dir can run next
/// to the normal one while two launches on the same data dir still stay single-instance.
#[cfg(windows)]
fn single_instance_mutex_name() -> String {
    mutex_name_for(std::env::var("HIVEMIND_DESKTOP_DATA_DIR").ok().as_deref())
}

/// Pure core of single_instance_mutex_name (unit-tested on every platform).
#[cfg_attr(not(windows), allow(dead_code))]
fn mutex_name_for(data_dir: Option<&str>) -> String {
    match data_dir {
        Some(dir) if !dir.trim().is_empty() => {
            let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
            for b in dir.trim().to_lowercase().bytes() {
                hash = (hash ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3);
            }
            format!("{SINGLE_INSTANCE_MUTEX}-{:08x}", hash as u32)
        }
        _ => SINGLE_INSTANCE_MUTEX.to_string(),
    }
}

/// v1.3.30: raw handle of this process's single-instance mutex (0 = none). Kept open for the whole process lifetime,
/// except that a seamless update handoff releases it right before starting the new version.
#[cfg_attr(not(windows), allow(dead_code))]
static SINGLE_INSTANCE_HANDLE: AtomicIsize = AtomicIsize::new(0);

/// True when another Hivemind Desktop is already running in this session. The first instance keeps the named mutex
/// handle open for its whole lifetime (Windows releases it when the process exits), so a second launch never starts a
/// second backend or overwrites the running instance's state.
#[cfg(windows)]
fn another_instance_running() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    let name: Vec<u16> = single_instance_mutex_name().encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `name` is a NUL-terminated UTF-16 buffer that outlives the call; GetLastError is read immediately after.
    match unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) } {
        Ok(handle) => {
            let already = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
            if already {
                surface_running_instance(); // e.g. hidden in the tray: show it again instead of doing nothing
            }
            // Never closed while we run (only release_single_instance does, for the seamless update handoff).
            if !already {
                SINGLE_INSTANCE_HANDLE.store(handle.0 as isize, Ordering::SeqCst);
            }
            already
        }
        Err(_) => false, // cannot tell: start normally rather than refuse to launch
    }
}
/// v2.0.0 Beta.2: off Windows, `<data_dir>/hivemind.lock` (holding our PID) marks the running instance, so two
/// launches never run two backends against one data folder. A data-dir override gets its own lock automatically.
#[cfg(not(windows))]
fn another_instance_running() -> bool {
    let Some(dir) = data_dir() else { return false };
    let _ = std::fs::create_dir_all(&dir);
    match acquire_unix_instance_lock(&dir) {
        Ok(Some(lock)) => {
            if let Ok(mut g) = UNIX_INSTANCE_LOCK.lock() {
                *g = Some(lock);
            }
            false
        }
        Ok(None) => {
            eprintln!("Hivemind Desktop is already running.");
            true
        }
        Err(_) => false, // cannot tell: start normally rather than refuse to launch
    }
}

/// v2.0.0 Beta.2: the held lockfile; taken (and dropped, which removes the file) on RunEvent::Exit.
#[cfg(not(windows))]
static UNIX_INSTANCE_LOCK: Mutex<Option<InstanceLock>> = Mutex::new(None);

/// Name of the single-instance lockfile inside the data dir (non-Windows).
#[cfg_attr(windows, allow(dead_code))]
const INSTANCE_LOCK_FILE: &str = "hivemind.lock";

/// v2.0.0 Beta.2: a held single-instance lockfile. Drop removes it, but only while it still holds our PID.
#[cfg_attr(windows, allow(dead_code))]
#[derive(Debug)]
struct InstanceLock {
    path: PathBuf,
    pid: u32,
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        if read_lock_pid(&self.path) == Some(self.pid) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

#[cfg_attr(windows, allow(dead_code))]
fn read_lock_pid(path: &Path) -> Option<u32> {
    std::fs::read_to_string(path).ok()?.trim().parse().ok()
}

/// True when `pid` is a live process: `/bin/kill -0 <pid>` (argv only, no shell, no libc, no unsafe).
#[cfg(not(windows))]
fn unix_pid_alive(pid: u32) -> bool {
    Command::new("/bin/kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn acquire_unix_instance_lock(data_dir: &Path) -> std::io::Result<Option<InstanceLock>> {
    acquire_instance_lock_with(data_dir, std::process::id(), unix_pid_alive)
}

/// Pure core of acquire_unix_instance_lock (unit-tested on every OS). Ok(Some) = we hold the lock; Ok(None) = a live
/// instance holds it; Err = the lock could not be created (the caller starts normally). A lock whose PID is dead,
/// corrupt or our own is stale (crash leftover): it is removed and `create_new` retried exactly once.
#[cfg_attr(windows, allow(dead_code))]
fn acquire_instance_lock_with(data_dir: &Path, pid: u32, is_alive: impl Fn(u32) -> bool) -> std::io::Result<Option<InstanceLock>> {
    let path = data_dir.join(INSTANCE_LOCK_FILE);
    let try_create = || -> std::io::Result<InstanceLock> {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&path)?;
        let lock = InstanceLock { path: path.clone(), pid };
        f.write_all(pid.to_string().as_bytes())?;
        Ok(lock)
    };
    match try_create() {
        Ok(lock) => return Ok(Some(lock)),
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
        Err(_) => {}
    }
    // A brand-new lock may not hold its PID yet (the other launch is between create_new and write): re-read once.
    let holder = read_lock_pid(&path).or_else(|| {
        std::thread::sleep(Duration::from_millis(100));
        read_lock_pid(&path)
    });
    if let Some(other) = holder {
        if other != pid && is_alive(other) {
            return Ok(None);
        }
    }
    let _ = std::fs::remove_file(&path);
    try_create().map(Some)
}

/// v1.3.30 seamless handoff: let the freshly installed version take the single-instance lock while this splash is
/// still on screen (idempotent).
#[cfg(windows)]
fn release_single_instance() {
    let raw = SINGLE_INSTANCE_HANDLE.swap(0, Ordering::SeqCst);
    if raw != 0 {
        // SAFETY: `raw` is the mutex handle stored by another_instance_running; swap(0) guarantees one close only.
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(windows::Win32::Foundation::HANDLE(raw as *mut core::ffi::c_void));
        }
    }
}

/// A second launch while the first instance sits hidden in the tray: bring its main window back (restore + focus)
/// instead of silently doing nothing. Plain Win32 (FindWindowW finds hidden top-level windows too).
#[cfg(windows)]
fn surface_running_instance() {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND};
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, GetWindowThreadProcessId, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOW};
    let Some(me) = std::env::current_exe().ok().and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase())) else { return };
    let title: Vec<u16> = "Hivemind Desktop".encode_utf16().chain(std::iter::once(0)).collect();
    // Only a window owned by a hivemind-desktop.exe process counts (never an Explorer window with the same title).
    let owned_by_us = |hwnd: HWND| -> bool {
        let mut pid = 0u32;
        // SAFETY: plain Win32 queries on a window handle / process id; the process handle is closed before returning.
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return false };
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
            let _ = CloseHandle(h);
            ok && String::from_utf16_lossy(&buf[..len as usize]).to_lowercase().ends_with(&me)
        }
    };
    let mut after: Option<HWND> = None;
    // SAFETY: `title` is a NUL-terminated UTF-16 buffer that outlives every call; HWNDs are only used right away.
    unsafe {
        for _ in 0..32 {
            let Ok(hwnd) = FindWindowExW(None, after, PCWSTR::null(), PCWSTR(title.as_ptr())) else { return };
            if hwnd.is_invalid() {
                return;
            }
            if owned_by_us(hwnd) {
                ensure_app_window_style(hwnd);
                // SW_RESTORE only for a minimized window: a maximized one must stay maximized (SW_SHOW keeps its state).
                let _ = ShowWindow(hwnd, SW_SHOW);
                if IsIconic(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                }
                register_taskbar_tab(hwnd);
                let _ = SetForegroundWindow(hwnd);
                return;
            }
            after = Some(hwnd);
        }
    }
}
#[cfg(not(windows))]
fn surface_running_instance() {}

// ==== Entry — identity, commands, window events and exit ====
/// v1.3.21 taskbar click minimize / restore: the explicit Windows AppUserModelID of this process. It MUST equal the
/// bundle `identifier` that the installer stamps on the Start-menu / desktop / pinned shortcuts (Tauri NSIS
/// `SetLnkAppUserModelId`) and that toasts use. Without it, a launch that does not go through a shortcut (autostart Run
/// key, installer "Run" after an update) gets an exe-path-derived ID, so the running window sits on its OWN taskbar
/// button, separate from the pinned icon; clicking the pinned icon then starts a second process whose
/// surface_running_instance only ever restores + focuses - it can never minimize the window like a normal app.
const APP_USER_MODEL_ID: &str = "dev.hivemind.desktop";

/// Must run before any window exists (Explorer groups a window by the process ID at creation time).
#[cfg(windows)]
fn set_app_user_model_id() {
    use windows::core::HSTRING;
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    // SAFETY: plain process-wide shell property set with a live, NUL-terminated HSTRING; no window or handle involved.
    let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(APP_USER_MODEL_ID)) };
}
#[cfg(not(windows))]
fn set_app_user_model_id() {}

pub fn run() {
    set_app_user_model_id();
    if another_instance_running() {
        return; // clean exit: the running instance keeps its backend, port and state untouched
    }
    // v1.3.30: a seamless update handoff child (no splash of its own) + leftover renamed exes from earlier updates.
    let argv: Vec<std::ffi::OsString> = std::env::args_os().collect();
    let _ = HANDOFF.set(handoff::parse_handoff_args(&argv));
    if let Ok(exe) = std::env::current_exe() {
        let _ = handoff::cleanup_leftovers(&exe);
    }
    let app = tauri::Builder::default()
        .manage(Shell::default())
        .manage(native_browser::NativeBrowser::default())
        .invoke_handler(tauri::generate_handler![
            splash_status,
            main_painted,
            reveal_frame_data,
            reveal_done,
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_open_popout,
            app_quit,
            win_quit,
            win_set_close_to_tray,
            win_set_start_with_windows,
            win_get_start_with_windows,
            win_set_window_effect,
            win_notify,
            win_pick_folder,
            win_pick_files,
            win_pick_image_or_folder,
            win_set_tray_busy,
            win_left_alt_held,
            win_sync_left_alt,
            native_browser::browser_native_open,
            native_browser::browser_native_switch,
            native_browser::browser_native_close_tab,
            native_browser::browser_native_bounds,
            native_browser::browser_native_visible,
            native_browser::browser_native_nav,
            native_browser::browser_native_capture,
            native_browser::browser_native_snapshot,
            native_browser::browser_native_agent_action,
            native_browser::browser_native_close,
            native_browser::browser_native_download_action,
            native_browser::browser_native_clear_data,
            native_browser::browser_native_configure,
            native_browser::browser_native_save_page,
            native_browser::browser_native_view_source,
            native_browser::browser_native_adblock_stats,
            native_browser::browser_native_toggle_theater,
            native_browser::browser_native_lens_zoom
        ])
        .on_window_event(|window, event| {
            // v1.3.17: forward native Windows Explorer file drops to the frontend with exact local disk paths
            if let tauri::WindowEvent::DragDrop(ev) = event {
                use tauri::{DragDropEvent, Emitter};
                let sf = window.scale_factor().unwrap_or(1.0);
                let label = window.label();
                let payload = match ev {
                    DragDropEvent::Enter { paths, position } => Some(serde_json::json!({
                        "kind": "enter",
                        "label": label,
                        "paths": paths.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>(),
                        "x": position.x,
                        "y": position.y,
                        "scaleFactor": sf,
                    })),
                    DragDropEvent::Over { position } => Some(serde_json::json!({
                        "kind": "over",
                        "label": label,
                        "x": position.x,
                        "y": position.y,
                        "scaleFactor": sf,
                    })),
                    DragDropEvent::Drop { paths, position } => Some(serde_json::json!({
                        "kind": "drop",
                        "label": label,
                        "paths": paths.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>(),
                        "x": position.x,
                        "y": position.y,
                        "scaleFactor": sf,
                    })),
                    DragDropEvent::Leave => Some(serde_json::json!({ "kind": "leave", "label": label })),
                    _ => None,
                };
                if let Some(p) = payload {
                    let _ = window.app_handle().emit_to(label, "hmd-file-drop", p);
                }
            }
            if let tauri::WindowEvent::Moved(_) = event {
                native_browser::notify_moved(window);
            }
            if let tauri::WindowEvent::Resized(_) = event {
                native_browser::notify_resized(window);
            }
            if let tauri::WindowEvent::ScaleFactorChanged { .. } = event {
                native_browser::notify_scale_changed(window);
            }
            if tracked_window(window.label()) {
                match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => record_window_state(window),
                    tauri::WindowEvent::Destroyed => save_window_states(window.app_handle()),
                    _ => {}
                }
            }
            // Alt+F4 / taskbar close of main: hide to the tray when close-to-tray is active, otherwise let it close.
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    save_window_states(window.app_handle());
                    if close_to_tray_active(window.app_handle()) {
                        api.prevent_close();
                        let _ = window.hide();
                        notify_minimized_with_active_bees(window.app_handle());
                    }
                }
            }
            // The main window going away (Alt+F4, taskbar close, win_close) always ends the app: pop-outs never
            // keep an invisible process + backend alive.
            if window.label() == "main" {
                if let tauri::WindowEvent::Destroyed = event {
                    let app = window.app_handle();
                    kill_backend(app);
                    app.exit(0);
                }
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let shell = app.state::<Shell>();
            if let Ok(mut map) = shell.window_states.lock() {
                *map = load_window_states();
            }
            let no_tray = std::env::var("HIVEMIND_NO_TRAY").map(|v| v.trim() == "1").unwrap_or(false);
            let tray_ok = !no_tray && build_tray(&handle).is_ok();
            shell.tray_ok.store(tray_ok, Ordering::SeqCst);
            shell.close_to_tray.store(tray_ok && initial_close_to_tray(), Ordering::SeqCst);
            if tray_ok {
                spawn_tray_spark_loop(handle.clone());
            }
            // v1.3.30: a seamless-handoff child never opens a second splash - the old one stays up until we are ready.
            // v2.0.0 Beta.2: Windows only. Without private APIs the transparent full-monitor splash is an opaque,
            // always-on-top window on macOS, so macOS/Linux show `main` directly once the backend is ready.
            #[cfg(windows)]
            if !test_background_mode() && handoff_args().is_none() {
                create_splash(&handle);
            }
            std::thread::spawn(move || boot(handle));
            audio_branding::start();
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Hivemind Desktop");

    // Exit order matters: the flag first, so a boot still running cannot leave a server behind, then the server, then the pages.
    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            handle.state::<Shell>().exiting.store(true, Ordering::SeqCst);
            save_window_states(handle);
            kill_backend(handle);
            audio_branding::stop();
            native_browser::close_page(handle);
            // v2.0.0 Beta.2: remove the non-Windows single-instance lockfile (InstanceLock::drop).
            #[cfg(not(windows))]
            if let Ok(mut g) = UNIX_INSTANCE_LOCK.lock() {
                g.take();
            }
            let shell = handle.state::<Shell>();
            shell.tray_spark_stop.store(true, Ordering::SeqCst);
            if let Ok(mut flag) = shell.tray_spark_cv.0.lock() {
                *flag = false;
                shell.tray_spark_cv.1.notify_all();
            };
        }
    });
}

// ==== Unit tests — pure helpers ====

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> tauri::Url {
        s.parse().expect("test URL parses")
    }

    #[test]
    fn instance_lock_acquire_block_stale_recovery_and_drop_cleanup() {
        let dir = std::env::temp_dir().join(format!("hmd-instance-lock-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(INSTANCE_LOCK_FILE);
        // Fresh acquire writes our PID.
        let first = acquire_instance_lock_with(&dir, 4242, |_| true).unwrap().expect("first launch gets the lock");
        assert_eq!(read_lock_pid(&path), Some(4242));
        // A second launch while 4242 is alive is refused and leaves the lock alone.
        assert!(acquire_instance_lock_with(&dir, 5151, |p| p == 4242).unwrap().is_none());
        assert_eq!(read_lock_pid(&path), Some(4242));
        // Drop removes the lockfile.
        drop(first);
        assert!(!path.exists());
        // Stale lock from a crashed PID is recovered.
        std::fs::write(&path, "999999").unwrap();
        let second = acquire_instance_lock_with(&dir, 5151, |_| false).unwrap().expect("stale lock is taken over");
        assert_eq!(read_lock_pid(&path), Some(5151));
        drop(second);
        assert!(!path.exists());
        // Corrupt lock content is treated as stale too.
        std::fs::write(&path, "not-a-pid").unwrap();
        let third = acquire_instance_lock_with(&dir, 6161, |_| true).unwrap().expect("corrupt lock is taken over");
        // Drop never deletes a lock that another instance has since taken over.
        std::fs::write(&path, "7171").unwrap();
        drop(third);
        assert_eq!(read_lock_pid(&path), Some(7171));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn applescript_text_cannot_break_out_of_its_literal() {
        assert_eq!(applescript_safe_text("Select project folder"), "Select project folder");
        let evil = "x\" & (do shell script \"id\") & \"\\\nnext";
        let safe = applescript_safe_text(evil);
        assert!(!safe.contains('"') && !safe.contains('\\') && !safe.chars().any(char::is_control));
        assert_eq!(applescript_safe_text("\"\"\n"), "Select");
        assert_eq!(applescript_safe_text(&"a".repeat(200)).len(), 80);
    }

    #[test]
    fn dialog_output_is_one_path_per_line() {
        assert_eq!(dialog_output_paths(b"/a/b c.png\n/d/e.txt\r\n\n"), vec!["/a/b c.png".to_string(), "/d/e.txt".to_string()]);
        assert!(dialog_output_paths(b"\n").is_empty());
    }

    #[test]
    fn splash_mute_hit_rect_tracks_dpi_and_monitor_origin() {
        assert_eq!(splash_mute_hit_rect(0, 0, 2560, 1440, 1.0), (1466, 942, 1500, 976));
        assert_eq!(splash_mute_hit_rect(0, 0, 2560, 1440, 1.25), (1512, 997, 1555, 1040));
        assert_eq!(splash_mute_hit_rect(-1920, 0, 1920, 1080, 1.0), (-774, 762, -740, 796));
        // Bad scale falls back cleanly to 1.0
        assert_eq!(splash_mute_hit_rect(0, 0, 1920, 1080, f64::NAN), (1146, 762, 1180, 796));
    }

    #[test]
    fn tauri_conf_windows_match_webview_args() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let wins = conf["app"]["windows"].as_array().expect("windows array");
        assert!(wins.len() >= 2);
        for w in wins {
            assert_eq!(
                w["additionalBrowserArgs"].as_str(),
                Some(WEBVIEW_ARGS),
                "every window sharing the default WebView2 data dir must pass identical additionalBrowserArgs (prevents 0x8007139F)"
            );
        }
    }

    #[test]
    fn app_url_accepts_only_our_local_server() {
        assert!(is_app_url(&url("http://127.0.0.1:4789/"), 4789));
        assert!(is_app_url(&url("http://127.0.0.1:4789/?popout=bees#token=abc"), 4789));
        assert!(is_app_url(&url("blob:http://127.0.0.1:4789/0b6f1c2e-1111-2222-3333-444455556666"), 4789));
        assert!(is_app_url(&url("about:blank"), 4789));
        for bad in [
            "http://127.0.0.1:3000/",                       // another local server (dev server)
            "http://127.0.0.1:4789@evil.example/",          // userinfo trick: host is evil.example
            "http://user:pw@127.0.0.1:4789/",               // credentials in the URL
            "https://127.0.0.1:4789/",                      // other scheme
            "http://localhost:4789/",                       // the shell only ever loads 127.0.0.1
            "http://127.0.0.2:4789/",
            "http://evil.example/",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///C:/Projects/my-app/index.html",
            "blob:http://127.0.0.1:3000/0b6f1c2e",
            "blob:https://evil.example/0b6f1c2e",
            "about:srcdoc",
            "tauri://localhost/index.html",
        ] {
            assert!(!is_app_url(&url(bad), 4789), "{bad} must be refused");
        }
    }

    #[test]
    fn local_origin_permission_check_is_strict() {
        assert!(is_local_origin("http://127.0.0.1:4789/", 4789));
        assert!(is_local_origin("http://127.0.0.1:4789", 4789));
        assert!(!is_local_origin("http://127.0.0.1:4789@evil.example/", 4789));
        assert!(!is_local_origin("http://127.0.0.1:4790/", 4789));
        assert!(!is_local_origin("http://localhost:4789.evil.example/", 4789));
        assert!(!is_local_origin("", 4789));
        assert!(!is_local_origin("not a url", 4789));
    }

    #[test]
    fn panel_ids_are_short_lowercase_identifiers() {
        for ok in ["bees", "plan", "chat_2", "a", "abcdefghijklmnopqrstuvwxyz012345"] {
            assert!(valid_panel_id(ok), "{ok}");
        }
        for bad in ["", "Bees", "../x", "a b", "a/b", "a#b", "a?b", "a.b", "é", "abcdefghijklmnopqrstuvwxyz0123456"] {
            assert!(!valid_panel_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn clean_text_strips_controls_caps_and_xml_escapes() {
        assert_eq!(clean_text("a<b>&\"c'", 64), "a&lt;b&gt;&amp;&quot;c&apos;");
        assert_eq!(clean_text("line1\nline2\u{7}", 64), "line1 line2");
        assert_eq!(clean_text("  padded  ", 64), "padded");
        assert_eq!(clean_text("ééééé", 3), "ééé"); // cap counts chars, never splits UTF-8
        assert_eq!(clean_text("<<<<", 2), "&lt;&lt;"); // cap applies before escaping
        assert_eq!(clean_text("", 10), "");
        assert!(!clean_text("</text><text>injected", 64).contains('<'));
    }

    const PRIMARY: MonitorRect = MonitorRect { x: 0, y: 0, width: 1920, height: 1080, scale: 1.0 };
    const LEFT_4K: MonitorRect = MonitorRect { x: -3840, y: -500, width: 3840, height: 2160, scale: 1.5 };

    fn st(x: i32, y: i32, width: u32, height: u32) -> WinState {
        WinState { x, y, width, height, maximized: false }
    }

    #[test]
    fn bounds_fit_on_primary_and_negative_coordinate_monitors() {
        assert!(rect_fits(&st(100, 100, 1200, 800), &[PRIMARY], 1080.0, 680.0));
        // monitor left of / above the primary (negative coordinates), 150 % DPI: min size scales with the monitor
        assert!(rect_fits(&st(-3000, -200, 1800, 1100), &[PRIMARY, LEFT_4K], 1080.0, 680.0));
        assert!(!rect_fits(&st(-3000, -200, 1300, 900), &[PRIMARY, LEFT_4K], 1080.0, 680.0), "smaller than min * 1.5");
    }

    #[test]
    fn bounds_fit_rejects_offscreen_minimized_degenerate_and_oversized() {
        assert!(!rect_fits(&st(-32000, -32000, 160, 28), &[PRIMARY], 360.0, 240.0), "minimized sentinel");
        assert!(!rect_fits(&st(5000, 5000, 1200, 800), &[PRIMARY], 1080.0, 680.0), "monitor unplugged");
        assert!(!rect_fits(&st(1900, 100, 1200, 800), &[PRIMARY], 1080.0, 680.0), "only 20 px visible");
        assert!(!rect_fits(&st(0, 0, 0, 800), &[PRIMARY], 1.0, 1.0));
        assert!(!rect_fits(&st(0, 0, 4000, 800), &[PRIMARY], 1.0, 1.0), "wider than the monitor");
        assert!(!rect_fits(&st(i32::MAX, i32::MAX, u32::MAX, u32::MAX), &[PRIMARY], 1.0, 1.0), "no overflow");
        assert!(!rect_fits(&st(i32::MIN, i32::MIN, u32::MAX, u32::MAX), &[PRIMARY, LEFT_4K], 1.0, 1.0));
        assert!(!rect_fits(&st(100, 100, 1200, 800), &[], 1.0, 1.0), "no monitors");
    }

    #[test]
    fn bounds_fit_survives_bad_scale_factors() {
        for scale in [f64::NAN, 0.0, -2.0, f64::INFINITY] {
            let m = MonitorRect { scale, ..PRIMARY };
            assert!(rect_fits(&st(100, 100, 1200, 800), &[m], 1080.0, 680.0), "scale {scale} counts as 1.0");
        }
    }

    #[test]
    fn window_state_json_tolerates_junk() {
        let ok: WinState = serde_json::from_str(r#"{"x":-1920,"y":-40,"width":1400,"height":900}"#).unwrap();
        assert_eq!(ok, WinState { x: -1920, y: -40, width: 1400, height: 900, maximized: false });
        assert!(serde_json::from_str::<WinState>(r#"{"x":0,"y":0,"width":-5,"height":10}"#).is_err());
        assert!(serde_json::from_str::<WinState>(r#"{"x":"a"}"#).is_err());
        assert!(tracked_window("main") && tracked_window("popout-bees"));
        assert!(!tracked_window("splash") && !tracked_window("reveal"));
    }

    /// Taskbar click minimize / restore: the process AUMID must match the shortcut AUMID (= bundle identifier),
    /// otherwise the running window gets its own taskbar button apart from the pinned icon.
    #[test]
    fn app_user_model_id_matches_bundle_identifier() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"].as_str(), Some(APP_USER_MODEL_ID));
    }

    #[test]
    fn mutex_name_is_stable_and_data_dir_scoped() {
        assert_eq!(mutex_name_for(None), SINGLE_INSTANCE_MUTEX);
        assert_eq!(mutex_name_for(Some("   ")), SINGLE_INSTANCE_MUTEX);
        let a = mutex_name_for(Some(r"C:\Projects\my-app\data"));
        assert!(a.starts_with(SINGLE_INSTANCE_MUTEX) && a.len() == SINGLE_INSTANCE_MUTEX.len() + 9);
        assert_eq!(a, mutex_name_for(Some(r" c:\projects\MY-APP\data ")), "case / whitespace insensitive");
        assert_ne!(a, mutex_name_for(Some(r"C:\Projects\other\data")));
    }

    #[test]
    fn spark_blend_never_writes_out_of_bounds() {
        let (w, h) = (4u32, 4u32);
        let mut buf = vec![0u8; (w * h * 4) as usize];
        for (x, y) in [(-1, 0), (0, -1), (4, 0), (0, 4), (i32::MAX, i32::MAX), (i32::MIN, 0)] {
            blend_spark_px(&mut buf, w, h, x, y, [255, 255, 255], 1.0);
        }
        assert!(buf.iter().all(|&b| b == 0));
        blend_spark_px(&mut buf, w, h, 3, 3, [200, 220, 255], 2.0); // strength clamps to 1
        assert_eq!(&buf[60..64], &[200, 220, 255, 242]);
        let mut short = vec![0u8; 10]; // a buffer shorter than w * h * 4 (bad icon data) is never indexed past its end
        blend_spark_px(&mut short, w, h, 3, 3, [1, 1, 1], 1.0);
        // huge icon dimensions: the old u32 y * w * 4 overflowed (debug panic); now simply out of the buffer -> no-op
        blend_spark_px(&mut short, 100_000, 100_000, 99_999, 99_999, [1, 1, 1], 1.0);
        blend_spark_px(&mut short, u32::MAX, u32::MAX, i32::MAX, i32::MAX, [1, 1, 1], f32::NAN);
        let frames = build_tray_spark_frames(&vec![0u8; (32 * 32 * 4) as usize], 32, 32);
        assert!(frames.len() >= 2 && frames.iter().all(|f| f.len() == 32 * 32 * 4));
        let _ = build_tray_spark_frames(&[], 0, 0); // degenerate icon: no panic
    }

    fn resp(state: &str, stage: Option<&str>, pct: Option<f32>, version: Option<&str>) -> BootUpdateResp {
        BootUpdateResp { state: state.into(), stage: stage.map(Into::into), pct, version: version.map(Into::into), installer: None, sha256: None }
    }

    #[test]
    fn splash_update_step_maps_real_stages_onto_the_honest_bar() {
        let at = |r: &BootUpdateResp| {
            let (_, step, sub) = splash_update_step(r);
            boot_progress::view(step, BootPath::Update, sub)
        };
        let dl = resp("updating", Some("downloading"), Some(50.0), Some("1.3.15"));
        assert_eq!(splash_update_step(&dl).0, "Downloading update v1.3.15... 50%");
        let v = at(&dl);
        assert_eq!((v.step, v.steps), (3, 5));
        assert!(v.progress > 0.4 && v.progress < 0.6, "50 % sits inside step 3/5");
        assert!(at(&resp("updating", Some("downloading"), Some(10.0), None)).progress < v.progress, "real % moves the bar");
        assert_eq!(splash_update_step(&resp("updating", Some("downloading"), Some(0.0), None)).0, "Downloading update...");

        let ver = resp("updating", Some("verifying"), None, Some("1.3.15"));
        assert_eq!(splash_update_step(&ver).0, "Verifying update v1.3.15...");
        assert!(at(&ver).progress > at(&resp("updating", Some("downloading"), Some(100.0), None)).progress);

        for stage in ["installing", "staged"] {
            let r = resp("updating", Some(stage), Some(100.0), Some("1.3.15"));
            assert_eq!(splash_update_step(&r).0, "Installing update v1.3.15...");
            assert_eq!((at(&r).step, at(&r).steps), (4, 5));
            assert!(at(&r).progress >= at(&ver).progress, "installing never moves the bar back");
        }
        let unknown = resp("updating", None, None, None);
        assert_eq!(splash_update_step(&unknown).1, BootStep::Checking);
        assert!(at(&resp("updating", Some("downloading"), Some(f32::NAN), None)).progress.is_finite());
    }

    #[test]
    fn startup_switches_prefer_shell_settings_then_unmigrated_state_json_then_defaults() {
        let dir = std::env::temp_dir().join(format!("hmd-shell-settings-test-{}", std::process::id()));
        let reset = |files: &[(&str, &str)]| {
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            for (name, body) in files {
                std::fs::write(dir.join(name), body).unwrap();
            }
            (hardware_acceleration_in(Some(dir.clone())), close_to_tray_in(Some(dir.clone())))
        };
        const STATE_OFF: (&str, &str) = ("state.json", r#"{"settings":{"hardwareAcceleration":false,"closeToTray":false}}"#);
        const STATE_ON: (&str, &str) = ("state.json", r#"{"settings":{"hardwareAcceleration":true,"closeToTray":true}}"#);
        const MARKER: (&str, &str) = ("v2_migrated.marker", "2.0.0\n");
        const DB: (&str, &str) = ("hivemind.db", "");
        let off = "{\"hardwareAcceleration\":false,\"closeToTray\":false}";

        assert_eq!((hardware_acceleration_in(None), close_to_tray_in(None)), (true, true), "no data folder");
        assert_eq!(reset(&[]), (true, true), "fresh folder: defaults");
        assert_eq!(reset(&[STATE_OFF]), (false, false), "never migrated: legacy state.json counts");
        assert_eq!(reset(&[STATE_OFF, MARKER]), (true, true), "marker: stale state.json is ignored");
        assert_eq!(reset(&[STATE_OFF, DB]), (true, true), "database present: stale state.json is ignored");
        // shell-settings.json wins on both sides of the migration, flat or nested, with or without a BOM
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, off), STATE_ON]), (false, false));
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, off), STATE_ON, MARKER, DB]), (false, false));
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, &format!("\u{feff}{{\"settings\":{off}}}")), MARKER]), (false, false));
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, "{\"hardwareAcceleration\":true,\"closeToTray\":true}"), STATE_OFF]), (true, true));
        // each key falls back on its own; corrupt files and non-boolean values never count
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, "{\"hardwareAcceleration\":false}"), MARKER]), (false, true));
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, "{\"closeToTray\":\"no\",\"hardwareAcceleration\":0}"), STATE_OFF]), (false, false));
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, "{oops"), STATE_OFF]), (false, false));
        assert_eq!(reset(&[(SHELL_SETTINGS_FILE, "{oops"), STATE_OFF, MARKER]), (true, true));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn staged_boot_status_carries_the_installer_for_the_seamless_handoff() {
        let body = r#"{"state":"staged","stage":"staged","pct":100,"version":"9.9.9","installer":"C:\\data\\updates\\upd-9.9.9-a\\hivemind-update-9.9.9.exe","sha256":"ab"}"#;
        let r: BootUpdateResp = serde_json::from_str(body).unwrap();
        assert_eq!(r.state, "staged");
        assert!(r.installer.as_deref().unwrap().ends_with("hivemind-update-9.9.9.exe"));
        assert_eq!(r.sha256.as_deref(), Some("ab"));
        let legacy: BootUpdateResp = serde_json::from_str(r#"{"state":"done"}"#).unwrap();
        assert!(legacy.installer.is_none() && legacy.sha256.is_none());
    }

    #[test]
    fn boot_status_request_asks_for_seamless_mode() {
        let src = include_str!("lib.rs");
        assert!(src.contains("GET /api/updates/boot-status?seamless=1 HTTP/1.1"));
    }

    #[test]
    fn decode_http_response_body_handles_plain_and_chunked() {
        let plain = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 16\r\n\r\n{\"state\":\"done\"}";
        assert_eq!(decode_http_response_body(plain.as_bytes()).as_deref(), Some("{\"state\":\"done\"}"));
        let chunked = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n{\"state\":\"done\"}\r\n0\r\n\r\n";
        assert_eq!(decode_http_response_body(chunked.as_bytes()).as_deref(), Some("{\"state\":\"done\"}"));
        let parsed: BootUpdateResp = serde_json::from_str(&decode_http_response_body(chunked.as_bytes()).unwrap()).unwrap();
        assert_eq!(parsed.state, "done");
        assert_eq!(decode_http_response_body(b"HTTP/1.1 401 Unauthorized\r\n\r\n{}"), None);
    }

    #[test]
    fn decode_http_response_body_never_panics_on_split_multibyte_chars() {
        // v1.3.35: a 4-byte emoji (U+1F600) and a 3-byte char split across chunk boundaries
        let emoji = "\u{1F600}".as_bytes();
        let euro = "\u{20AC}".as_bytes();
        let mut raw: Vec<u8> = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        let part1: Vec<u8> = [b"{\"version\":\"a".as_slice(), &emoji[..2]].concat();
        let part2: Vec<u8> = [&emoji[2..], euro[..1].as_ref()].concat();
        let part3: Vec<u8> = [&euro[1..], b"\",\"state\":\"done\"}".as_slice()].concat();
        for part in [&part1, &part2, &part3] {
            raw.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
            raw.extend_from_slice(part);
            raw.extend_from_slice(b"\r\n");
        }
        raw.extend_from_slice(b"0\r\n\r\n");
        let body = decode_http_response_body(&raw).expect("decodes");
        assert_eq!(body, "{\"version\":\"a\u{1F600}\u{20AC}\",\"state\":\"done\"}");
        let parsed: BootUpdateResp = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed.state, "done");
        assert_eq!(parsed.version.as_deref(), Some("a\u{1F600}\u{20AC}"));
        // a truncated chunk and a garbage size line return None instead of panicking
        assert_eq!(decode_http_response_body(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n\xF0\x9F"), None);
        assert_eq!(decode_http_response_body(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\nabc\r\n"), None);
    }
}
