//! Hivemind Desktop - frameless Tauri 2 shell around the local Node server.
//!
//! Boot sequence (background thread, the transparent splash stays responsive meanwhile):
//!   1. generate a random 32-byte (64 hex chars) per-launch access token;
//!   2. find node.exe + the sibling / bundled `server/index.mjs`, pick port 4789 (or a free fallback port);
//!   3. spawn the server hidden (CREATE_NO_WINDOW) with PORT, HIVEMIND_ACCESS_TOKEN and HIVEMIND_PARENT_PID;
//!   4. poll GET /api/health until it answers (clean error on the splash if Node is missing or the server dies);
//!   5. keep the splash up for at least MIN_SPLASH, create the hidden `main` window at
//!      http://127.0.0.1:<port>/#token=<token>, show it once loaded, fade the splash out and close it.
//! On exit the whole Node process tree is killed (taskkill /T /F), so no orphan survives the app.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const PREFERRED_PORT: u16 = 4789;
const MIN_SPLASH: Duration = Duration::from_millis(1800);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(45);
const SPLASH_FADE: Duration = Duration::from_millis(550);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// What the splash shows; polled by splash.js through the `splash_status` command.
#[derive(Clone, Serialize, Default)]
struct SplashStatus {
    text: String,
    progress: f32,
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
}

impl Shell {
    fn set(&self, text: &str, progress: f32) {
        if let Ok(mut s) = self.status.lock() {
            s.text = text.to_string();
            s.progress = progress.clamp(0.0, 1.0);
        }
    }
    fn update(&self, f: impl FnOnce(&mut SplashStatus)) {
        if let Ok(mut s) = self.status.lock() {
            f(&mut s);
        }
    }
}

// ------------------------------------------------------------------------------------------------ commands

#[tauri::command]
fn splash_status(shell: tauri::State<'_, Shell>) -> SplashStatus {
    shell.status.lock().map(|s| s.clone()).unwrap_or_default()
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
/// pop-out or hidden window can keep the process alive). Closing a pop-out window closes ONLY that window.
#[tauri::command]
fn win_close(app: AppHandle, window: tauri::Window) -> Result<(), String> {
    if window.label() == "main" {
        kill_backend(&app);
        let _ = window.close();
        app.exit(0);
        return Ok(());
    }
    window.close().map_err(|e| e.to_string())
}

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
        .title(format!("{} - Hivemind Desktop", if clean_title.is_empty() { "Panel" } else { clean_title.as_str() }))
        .inner_size(760.0, 560.0)
        .min_inner_size(360.0, 240.0)
        .decorations(false)
        .resizable(true)
        .visible(true)
        .build()
        .map_err(|e| e.to_string())?;
    grant_local_microphone(&win);
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

// ------------------------------------------------------------------------------------------------ helpers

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
    None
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

fn log_path() -> PathBuf {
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
        cmd.env("HIVEMIND_EXEC_HELPER", exe);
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
    cmd.spawn()
}

/// Kill the Node backend and every child it started (workers, terminal, GPU helper).
fn kill_backend(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let Some(mut child) = shell.backend.lock().ok().and_then(|mut g| g.take()) else { return };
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
    let _ = child.kill();
    let _ = child.wait();
}

/// Grant microphone access (GPT Realtime Voice / local speech) to the local server origin only.
#[cfg(windows)]
fn grant_local_microphone(win: &WebviewWindow) {
    let _ = win.with_webview(|wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        };
        use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            let mut uri = windows::core::PWSTR::null();
            args.Uri(&mut uri)?;
            let uri = take_pwstr(uri);
            if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE && is_local_origin(&uri) {
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    });
}

#[cfg(not(windows))]
fn grant_local_microphone(_win: &WebviewWindow) {}

fn is_local_origin(uri: &str) -> bool {
    uri.starts_with("http://127.0.0.1:") || uri.starts_with("http://localhost:")
}

// ------------------------------------------------------------------------------------------------ boot

fn fail(app: &AppHandle, msg: String) {
    if let Some(shell) = app.try_state::<Shell>() {
        shell.update(|s| {
            s.error = Some(msg.clone());
            s.text = "Hivemind Desktop could not start".into();
        });
    }
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.show();
    }
}

fn boot(app: AppHandle) {
    let t0 = Instant::now();
    let shell = app.state::<Shell>();
    shell.set("Starting Queen Bee & CLI bridge...", 0.08);

    let Some(node) = find_node() else {
        return fail(&app, "Node.js 22+ was not found. Install Node.js (nodejs.org), then relaunch Hivemind Desktop.".into());
    };
    let Some(entry) = find_server_entry(&app) else {
        return fail(&app, "The local server (server/index.mjs) was not found next to Hivemind Desktop.".into());
    };
    let port = pick_port();
    let token = random_token();
    if let Ok(mut g) = shell.endpoint.lock() {
        *g = Some((port, token.clone()));
    }
    shell.set("Starting Queen Bee & CLI bridge...", 0.18);
    match spawn_backend(&node, &entry, port, &token) {
        Ok(child) => {
            if let Ok(mut g) = shell.backend.lock() {
                *g = Some(child);
            }
        }
        Err(e) => return fail(&app, format!("Could not start Node.js: {e}")),
    }

    // Poll /api/health until the server answers (or dies / times out).
    let mut progress = 0.2f32;
    loop {
        if health_ok(port) {
            break;
        }
        let exited = shell
            .backend
            .lock()
            .ok()
            .and_then(|mut g| g.as_mut().and_then(|c| c.try_wait().ok().flatten()));
        if let Some(code) = exited {
            return fail(&app, format!("The local server exited ({code}). Log: {}", log_path().display()));
        }
        if t0.elapsed() > HEALTH_TIMEOUT {
            kill_backend(&app);
            return fail(&app, format!("The local server did not answer within {} s. Log: {}", HEALTH_TIMEOUT.as_secs(), log_path().display()));
        }
        progress = (progress + 0.035).min(0.8);
        shell.set("Waking the hive...", progress);
        std::thread::sleep(Duration::from_millis(250));
    }
    shell.set("Queen Bee is ready", 0.88);

    // Never a jarring flash: the splash stays up for at least MIN_SPLASH.
    if let Some(rest) = MIN_SPLASH.checked_sub(t0.elapsed()) {
        std::thread::sleep(rest);
    }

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
    let builder = match WebviewWindowBuilder::from_config(&app, &cfg) {
        Ok(b) => b,
        Err(e) => return fail(&app, format!("main window: {e}")),
    };
    let main = match builder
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
    grant_local_microphone(&main);
    shell.set("Opening Hivemind...", 0.96);
    let _ = rx.recv_timeout(Duration::from_secs(10));

    shell.update(|s| {
        s.ready = true;
        s.fade = true;
        s.progress = 1.0;
        s.text = "Ready".into();
    });
    let _ = main.show();
    let _ = main.set_focus();
    std::thread::sleep(SPLASH_FADE);
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

/// Name of the per-session mutex that marks a running instance.
#[cfg(windows)]
const SINGLE_INSTANCE_MUTEX: &str = r"Local\HivemindDesktopSingleInstance";

/// True when another Hivemind Desktop is already running in this session. The first instance keeps the named mutex
/// handle open for its whole lifetime (Windows releases it when the process exits), so a second launch never starts a
/// second backend or overwrites the running instance's state.
#[cfg(windows)]
fn another_instance_running() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    let name: Vec<u16> = SINGLE_INSTANCE_MUTEX.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: `name` is a NUL-terminated UTF-16 buffer that outlives the call; GetLastError is read immediately after.
    match unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) } {
        Ok(handle) => {
            let already = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
            // Intentionally never closed: the handle must live as long as this process.
            let _ = handle;
            already
        }
        Err(_) => false, // cannot tell: start normally rather than refuse to launch
    }
}
#[cfg(not(windows))]
fn another_instance_running() -> bool {
    false
}

pub fn run() {
    if another_instance_running() {
        return; // clean exit: the running instance keeps its backend, port and state untouched
    }
    let app = tauri::Builder::default()
        .manage(Shell::default())
        .invoke_handler(tauri::generate_handler![splash_status, win_minimize, win_toggle_maximize, win_close, win_open_popout, app_quit])
        .on_window_event(|window, event| {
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
            std::thread::spawn(move || boot(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Hivemind Desktop");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            kill_backend(handle);
        }
    });
}
