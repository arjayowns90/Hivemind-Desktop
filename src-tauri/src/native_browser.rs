//! Native built-in Browser: real WebView2 pages docked inside the main window (`Window::add_child`).
//!
//! Owns: the page of every Browser tab and popup, its place on screen, downloads, permissions, ad blocking and agent steps.
//! Does NOT own: tab order, bars and menus (browser_panel.js, browser_tabs.js), saved browser data (browser_store.mjs).
//! Data flow: UI command -> main window only -> checked arguments -> WebView2 on the UI thread. Page event -> tab id -> UI.
//! Partners: lib.rs (browser arguments, page picture, window events), audio_branding.rs (whose sound it is), airspace.js.
//! Rules: GPU-04, GPU-06, GPU-07, GPU-08, GPU-12, BRW-02 to BRW-09, BRW-11, BRW-12, AUD-05, DAT-07.
//!
//! v1.3.0: every tab is its own child webview (label `browser-tab-<id>`); only the active one is ever shown. All normal
//! tabs share one persistent profile folder (`<data dir>/browser-profile-native`), so a sign-in counts in every tab,
//! survives a restart and never mixes with Hivemind's own storage or the user's everyday browser. Private tabs use
//! `incognito(true)` so nothing is written to history or persistent profile storage.
//!
//! Security:
//! - `capabilities/default.json` is scoped by WEBVIEW label (never naming `browser-tab-*` or `browser-popup-*`).
//! - Every command checks `only_host(&webview)?` (main webview only).
//! - `validate_native_browser_url` guards top-level navigations, sub-frame navigations (`add_FrameNavigationStarting`),
//!   and tracked guarded popups (`browser-popup-<n>` via `NewWindowResponse::Create`).
//! - `add_WebResourceRequested` blocks every sub-resource request to loopback `hmd_port` while allowing all other
//!   `localhost` dev ports (`localhost:3000`, `5173`, etc.).
//! - v2.3 (GPU-12) ad & tracker blocking: at most `ADBLOCK_MAX_SCOPED_PATTERNS` scoped `https://<host>/*` +
//!   `https://*.<host>/*` filters (never `*`), checked in-memory with a non-blocking `try_read`; domains past the cap go
//!   through CDP `Network.setBlockedURLs` per tab, and cosmetic rules inject one `<style id="hmd-adblock-cosmetic">`.
//! - Single native download handler (`ICoreWebView2_4::add_DownloadStarting`) with dangerous-extension confirmation,
//!   custom folder enforcement, and live Pause / Resume / Cancel tracking.

use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Url, Webview, WebviewUrl, WebviewWindowBuilder};

use crate::{capture_preview_png, data_dir, Shell};

// ==== Names, limits and the scripts that run inside pages ====
/// Every tab's webview label starts with this; no capability ever names it.
const TAB_PREFIX: &str = "browser-tab-";
/// Every controlled popup window label starts with this; no capability ever names it.
const POPUP_PREFIX: &str = "browser-popup-";
/// The tab used by callers that name none.
const DEFAULT_TAB: &str = "default";
const TAB_ID_MAX: usize = 32;
/// Most tabs with a live WebView2 page at the same time (UI soft cap is 60 with LRU eviction).
const MAX_LIVE_TABS: usize = 24;
const HOST: &str = "main";
const EVENT: &str = "browser-native-event";
const PROFILE_DIR: &str = "browser-profile-native";
const URL_MAX: usize = 8192;
/// A stage smaller than this (logical px) hides the page instead of squeezing it.
const MIN_SIDE: f64 = 10.0;
/// Longest wait for the start-up jigsaw to finish before the first page is created.
const REVEAL_WAIT: Duration = Duration::from_secs(15);
const CAPTURE_TIMEOUT: Duration = Duration::from_millis(4000);
const CDP_TIMEOUT: Duration = Duration::from_millis(8000);
/// v2.5.1: longest wait for WebView2 to report that browsing data is really cleared (a big cache takes a while).
#[cfg_attr(not(windows), allow(dead_code))]
const CLEAR_DATA_TIMEOUT: Duration = Duration::from_secs(15);
/// WebView2 captures the NEXT painted frame, and a page at rest paints none (measured: 1.5 s instead of ~45 ms). This
/// invisible quarter-second fade makes it paint without touching the page's content.
const PAINT_NUDGE_JS: &str = "try { document.documentElement.animate([{ opacity: 0.999 }, { opacity: 1 }], { duration: 250 }); } catch {}";
/// v1.3.0: injected into browser tabs only:
///  1. On youtube.com top-level documents: lifts YouTube's Theater Mode bottom reserve so video fills 100% of pane
///     height (supports both `ytd-watch-flexy` and `ytd-watch-grid`, uses `var(--ytd-masthead-height, 56px)`, and
///     re-applies on `yt-navigate-finish`).
///  2. On all pages: forwards Left Alt+Wheel (v1.3.31; Shift+Wheel stays sideways scroll) & Ctrl+Shift+0 to Rust for
///     real optical camera-lens zoom (never reflows!). Must match `web/lens_zoom.js` `isLensWheel` — see `lens_keys_held`.
///  3. Wave 7: Universal webpage top-bar & sidebar drag-to-dock engine (`page_dock_init.js`, top-level document only).
///  5. v2.4.1: on Google hosts only, one `<style id="hmd-no-browser-nag">` hides the browser-download callout
///     (`ogs.google.com/widget/callout` iframe, "Choose Chrome" dialog, Chrome promo) - never results or sign-in.
///  4. v2.3: universal Fill-Pane Theater `window.__hmdToggleFillPane()` for any site's dominant `<video>`
///     (`fill_pane_init.js`; YouTube's automatic theater CSS above stays as is).
const BROWSER_UX_INIT_JS: &str = concat!(
    r#"(function(){
  if (window.__hmdBrowserUx) return; window.__hmdBrowserUx = 1;
  try {
    if (/(^|\.)google\.[a-z.]+$/i.test(location.hostname)) {
      const addNag = () => {
        if (document.getElementById('hmd-no-browser-nag')) return;
        const s = document.createElement('style'); s.id = 'hmd-no-browser-nag';
        s.textContent = 'iframe[name="callout"][src*="ogs.google.com/widget/callout"], div[aria-label*="Choose Chrome"], div[data-promo-id*="chrome"] { display: none !important; }';
        (document.head || document.documentElement).appendChild(s);
      };
      if (document.head || document.documentElement) addNag();
      document.addEventListener('DOMContentLoaded', addNag, { once: true });
    }
  } catch {}
  try {
    if (window === window.top && /(^|\.)youtube\.com$/i.test(location.hostname)) {
      const addStyle = () => {
        if (document.getElementById('hmd-theater-full')) return;
        const s = document.createElement('style'); s.id = 'hmd-theater-full';
        s.textContent = 'ytd-watch-flexy[theater]:not([fullscreen]) #full-bleed-container.ytd-watch-flexy, ytd-watch-flexy[full-bleed-player]:not([fullscreen]) #full-bleed-container.ytd-watch-flexy, ytd-watch-flexy[theater]:not([fullscreen]) #player-full-bleed-container.ytd-watch-flexy, ytd-watch-grid[theater]:not([fullscreen]) #full-bleed-container.ytd-watch-grid, ytd-watch-grid[full-bleed-player]:not([fullscreen]) #full-bleed-container.ytd-watch-grid, ytd-watch-grid[theater]:not([fullscreen]) #player-full-bleed-container.ytd-watch-grid { max-height: calc(100vh - var(--ytd-masthead-height, 56px)) !important; height: calc(100vh - var(--ytd-masthead-height, 56px)) !important; }';
        (document.head || document.documentElement).appendChild(s);
      };
      if (document.head || document.documentElement) addStyle();
      document.addEventListener('DOMContentLoaded', addStyle, { once: true });
      window.addEventListener('yt-navigate-finish', addStyle);
    }
  } catch {}
  const post = (m) => { try { window.chrome && window.chrome.webview && window.chrome.webview.postMessage(m); } catch {} };
  let lAlt = false, rAlt = false, altZoomed = false;
  window.__hmdSetLAlt = (v) => { lAlt = !!v; if (!lAlt) altZoomed = false; };
  const altClear = () => { const had = lAlt; lAlt = false; rAlt = false; altZoomed = false; if (had) post('hmd_alt_left:0'); };
  window.addEventListener('keydown', (e) => {
    if (e.code === 'AltLeft') { if (!e.repeat) { altZoomed = false; post('hmd_alt_left:1'); } lAlt = true; } else if (e.code === 'AltRight') rAlt = true;
  }, true);
  window.addEventListener('keyup', (e) => {
    if (e.code === 'AltRight') { rAlt = false; return; }
    if (e.code !== 'AltLeft') return;
    lAlt = false; post('hmd_alt_left:0'); if (altZoomed) e.preventDefault(); altZoomed = false;
  }, true);
  window.addEventListener('blur', altClear);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') altClear(); });
  window.addEventListener('wheel', (e) => {
    if (!e.altKey) { if (lAlt) post('hmd_alt_left:0'); lAlt = false; rAlt = false; }
    if (!rAlt && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.deltaY) {
      if (lAlt) { e.preventDefault(); e.stopPropagation(); altZoomed = true; }
      post(e.deltaY < 0 ? 'hmd_lens:in' : 'hmd_lens:out');
    }
  }, { capture: true, passive: false });
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (e.key === '0' || e.code === 'Digit0')) {
      e.preventDefault(); e.stopPropagation();
      post('hmd_lens:reset');
    }
  }, true);
  window.addEventListener('pointerdown', (e) => {
    if (e.button === 1 && (e.ctrlKey || e.metaKey) && !e.altKey) {
      e.preventDefault(); e.stopPropagation();
      post(e.shiftKey ? 'hmd_pane_middle:Ctrl+Shift+MiddleClick' : 'hmd_pane_middle:Ctrl+MiddleClick');
    }
  }, true);
  window.addEventListener('mousedown', (e) => {
    if (e.button === 1 && (e.ctrlKey || e.metaKey) && !e.altKey) {
      e.preventDefault(); e.stopPropagation();
    }
  }, true);
  window.addEventListener('auxclick', (e) => {
    if (e.button === 1 && (e.ctrlKey || e.metaKey) && !e.altKey) {
      e.preventDefault(); e.stopPropagation();
    }
  }, true);
})();"#,
    "\n",
    include_str!("page_dock_init.js"),
    "\n",
    include_str!("overlay_menu_init.js"),
    "\n",
    include_str!("page_state_init.js"),
    "\n",
    include_str!("fill_pane_init.js")
);

/// v1.3.12 page memory: asks the page script for its latest video second / scroll offset (tab switch, tab close).
const PAGE_STATE_FLUSH_JS: &str = "try { window.__hmdPageState && window.__hmdPageState.flush(); } catch {}";
/// v2.2.0 single-audio-source auto-pause: pauses active `<video>`/`<audio>` elements (incl. open shadow roots) and
/// remembers ONLY the elements this call paused so user-paused media is never resumed automatically.
const MEDIA_PAUSE_JS: &str = r#"(function(){try{var out=[];var seen=new Set();var walk=function(root){if(!root||seen.has(root))return;seen.add(root);var els=root.querySelectorAll?root.querySelectorAll('video,audio,*'):[];for(var i=0;i<els.length;i++){var el=els[i];if((el.tagName==='VIDEO'||el.tagName==='AUDIO')&&!el.paused&&!el.ended&&!el.muted&&el.volume>0){try{el.dataset.hmdAutoPaused='1';el.pause();out.push(el);}catch(e){}}if(el.shadowRoot)walk(el.shadowRoot);}};walk(document);if(out.length)window.__hmdAutoPausedMedia=out;}catch(e){}})();"#;
/// v2.2.0 single-audio-source auto-resume: resumes only media elements paused by `MEDIA_PAUSE_JS`.
const MEDIA_RESUME_JS: &str = r#"(function(){try{var list=Array.isArray(window.__hmdAutoPausedMedia)?window.__hmdAutoPausedMedia:[];window.__hmdAutoPausedMedia=[];for(var i=0;i<list.length;i++){var el=list[i];if(el&&el.isConnected&&el.dataset&&el.dataset.hmdAutoPaused==='1'){delete el.dataset.hmdAutoPaused;if(el.paused&&!el.ended){try{var p=el.play();if(p&&p.catch)p.catch(function(){});}catch(e){}}}}}catch(e){}})();"#;
/// Longest page-memory message a page may post (an address of up to `URL_MAX` plus a few numbers).
const PAGE_MSG_MAX: usize = URL_MAX + 512;
/// Upper bounds for reported seconds and pixels (anything larger is junk from the page).
const PAGE_MEDIA_MAX_S: f64 = 1_000_000.0;
const PAGE_SCROLL_MAX_PX: f64 = 10_000_000.0;

/// Executable / script / archive-mount extensions that require explicit user confirmation before downloading.
const DANGEROUS_DOWNLOAD_EXTS: &[&str] = &[
    ".exe", ".msi", ".bat", ".cmd", ".ps1", ".vbs", ".js", ".hta", ".lnk", ".scr", ".pif", ".com", ".cpl", ".reg",
    ".jar", ".xlsm", ".docm", ".iso", ".img", ".vhd", ".vhdx", ".appinstaller", ".jnlp",
];

// ==== State — what the UI asked for and which pages are open ====
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TrackingLevel {
    #[default]
    None,
    Basic,
    Balanced,
    Strict,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PopupPolicyMode {
    #[default]
    SigninOnly,
    Allow,
    Block,
}

#[derive(Clone, Copy, Debug, Default)]
struct PendingCreateOpts {
    muted: bool,
    private: bool,
}

/// What the UI asked for. Only the active tab's page ever shows, and only while `wanted` and not `tiny`.
pub struct NativeBrowser {
    wanted: AtomicBool,
    tiny: AtomicBool,
    /// The tab in front (it may have no page yet).
    active_tab: Mutex<Option<String>>,
    /// Tabs with a live page, or with one being created.
    open_tabs: Mutex<Vec<String>>,
    /// Controlled popup windows created via `on_new_window` (`browser-popup-<n>`).
    popup_labels: Mutex<Vec<String>>,
    popup_seq: AtomicU64,
    download_seq: AtomicU64,
    /// Last docked stage bounds (never overwritten by monitor fullscreen).
    last_bounds: Mutex<Option<Place>>,
    /// Saved bounds from before monitor fullscreen started.
    pre_fs_bounds: Mutex<Option<Place>>,
    /// v1.3.0: tab currently driving monitor fullscreen (if any) + whether `main` was maximized before fullscreen.
    fullscreen_tab: Mutex<Option<String>>,
    was_maximized: AtomicBool,
    /// v1.3.0: per-tab camera-lens optical scale (1.0 ..= 3.0) for Left Alt+Scroll (v1.3.31).
    lens_scales: Mutex<HashMap<String, f64>>,
    /// One creation at a time (two quick clicks on Go must not build two webviews).
    opening: Mutex<()>,
    /// Options for the currently serialized `create()` call (held while `opening` lock is acquired).
    pending_opts: Mutex<PendingCreateOpts>,
    /// Runtime browser settings synced from the UI/server.
    tracking_level: Mutex<TrackingLevel>,
    popup_mode: Mutex<PopupPolicyMode>,
    downloads_dir: Mutex<Option<String>>,
    ask_download_confirm: AtomicBool,
    /// Wave 7: universal webpage top-bar & sidebar drag-to-dock grips (default: true).
    page_bar_docking: AtomicBool,
    /// v1.3.1: single-use cryptographic nonce `(tab_id, hex_nonce)` for in-page Shadow DOM menu overlays
    /// (zero extra Win32 HWNDs, zero GPU/DWM overlay conflict, zero video freeze).
    menu_nonce: Mutex<Option<(String, String)>>,
    /// origin -> (permission_kind -> "allow" | "deny" | "default")
    site_permissions: Mutex<HashMap<String, HashMap<String, String>>>,
    /// Tabs whose page runs in a private (incognito) session: never available to agent browsing.
    private_tabs: Mutex<HashSet<String>>,
    /// v2.5.1: what the last `needsApproval` answer of an agent tab was about (tab id -> kind + target). Single use.
    agent_approvals: Mutex<HashMap<String, AgentApproval>>,
    /// v2.3 (GPU-12): ad & tracker blocker shared with every tab's `WebResourceRequested` handler.
    adblock: Arc<Adblock>,
}

impl Default for NativeBrowser {
    fn default() -> Self {
        Self {
            wanted: AtomicBool::new(false),
            tiny: AtomicBool::new(false),
            active_tab: Mutex::new(None),
            open_tabs: Mutex::new(Vec::new()),
            popup_labels: Mutex::new(Vec::new()),
            popup_seq: AtomicU64::new(0),
            download_seq: AtomicU64::new(0),
            last_bounds: Mutex::new(None),
            pre_fs_bounds: Mutex::new(None),
            fullscreen_tab: Mutex::new(None),
            was_maximized: AtomicBool::new(false),
            lens_scales: Mutex::new(HashMap::new()),
            opening: Mutex::new(()),
            pending_opts: Mutex::new(PendingCreateOpts::default()),
            tracking_level: Mutex::new(TrackingLevel::default()),
            popup_mode: Mutex::new(PopupPolicyMode::default()),
            downloads_dir: Mutex::new(None),
            ask_download_confirm: AtomicBool::new(false),
            page_bar_docking: AtomicBool::new(true),
            menu_nonce: Mutex::new(None),
            site_permissions: Mutex::new(HashMap::new()),
            private_tabs: Mutex::new(HashSet::new()),
            agent_approvals: Mutex::new(HashMap::new()),
            adblock: Arc::new(Adblock::default()),
        }
    }
}

// ==== Pure rules — tab names, downloads, shortcuts and addresses ====

/// 1 to 32 of `a-z 0-9 _ -`, or nothing for the default tab.
fn validate_tab_id(raw: Option<&str>) -> Result<String, String> {
    let id = raw.unwrap_or(DEFAULT_TAB);
    let ok = (1..=TAB_ID_MAX).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
    if ok {
        Ok(id.to_string())
    } else {
        Err("that is not a valid tab id".into())
    }
}

fn tab_label(tab_id: &str) -> Result<String, String> {
    validate_tab_id(Some(tab_id)).map(|id| format!("{TAB_PREFIX}{id}"))
}

fn parse_tracking_level(raw: &str) -> Option<TrackingLevel> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "none" => Some(TrackingLevel::None),
        "basic" => Some(TrackingLevel::Basic),
        "balanced" => Some(TrackingLevel::Balanced),
        "strict" => Some(TrackingLevel::Strict),
        _ => None,
    }
}

fn parse_popup_mode(raw: &str) -> Option<PopupPolicyMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "signin_only" | "signin" | "default" => Some(PopupPolicyMode::SigninOnly),
        "allow" => Some(PopupPolicyMode::Allow),
        "block" => Some(PopupPolicyMode::Block),
        _ => None,
    }
}

/// True when a file name ends in a dangerous executable / script / disc-image extension.
pub fn is_dangerous_download(name: &str) -> bool {
    let cleaned = name.trim().trim_end_matches(['.', ' ']).to_ascii_lowercase();
    DANGEROUS_DOWNLOAD_EXTS.iter().any(|ext| cleaned.ends_with(ext))
}

/// Strip directory components and unsafe characters from a suggested download file name.
fn sanitize_download_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "download".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

/// Resolve a safe destination path inside `custom_dir` (auto-deduping `name (1).ext` when present).
fn resolve_download_path(custom_dir: Option<&str>, default_path: &str) -> Option<PathBuf> {
    let dir_str = custom_dir?.trim();
    if dir_str.is_empty() {
        return None;
    }
    let dir = Path::new(dir_str);
    if !dir.is_dir() {
        return None;
    }
    let file_name = sanitize_download_filename(default_path);
    let candidate = dir.join(&file_name);
    if !candidate.exists() {
        return Some(candidate);
    }
    let stem = Path::new(&file_name).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "download".into());
    let ext = Path::new(&file_name).extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    for i in 1..=999 {
        let next = dir.join(format!("{stem} ({i}){ext}"));
        if !next.exists() {
            return Some(next);
        }
    }
    Some(candidate)
}

/// The browser shortcut a key press in the page stands for: (action, the same keys in Settings > Keybinds spelling).
/// Exact modifiers only, so Hivemind's own keys (Ctrl+Tab, Ctrl+Alt+1..6, Ctrl+K, ...) and AltGr typing never match.
fn chrome_shortcut(vk: u32, ctrl: bool, shift: bool, alt: bool) -> Option<(&'static str, String)> {
    const TABS: [&str; 9] = ["tab_1", "tab_2", "tab_3", "tab_4", "tab_5", "tab_6", "tab_7", "tab_8", "tab_9"];
    let hit = |action, combo: &str| Some((action, combo.to_string()));
    match (ctrl, shift, alt) {
        (true, false, false) => match vk {
            0x54 => hit("new_tab", "Ctrl+T"),
            0x57 => hit("close_tab", "Ctrl+W"),
            0x4C => hit("focus_url", "Ctrl+L"),
            0x52 => hit("reload", "Ctrl+R"),
            0x48 => hit("history", "Ctrl+H"),
            0x44 => hit("bookmark", "Ctrl+D"),
            0x4A => hit("downloads", "Ctrl+J"),
            0x50 => hit("print", "Ctrl+P"),
            0x53 => hit("save_page", "Ctrl+S"),
            0x55 => hit("view_source", "Ctrl+U"),
            0x46 => hit("find", "Ctrl+F"),
            0x21 => hit("prev_tab", "Ctrl+PageUp"),
            0x22 => hit("next_tab", "Ctrl+PageDown"),
            0x31..=0x39 => hit(TABS[(vk - 0x31) as usize], &format!("Ctrl+{}", vk - 0x30)),
            0x61..=0x69 => hit(TABS[(vk - 0x61) as usize], &format!("Ctrl+{}", vk - 0x60)), // number pad
            _ => None,
        },
        (true, true, false) => match vk {
            0x54 => hit("reopen_tab", "Ctrl+Shift+T"),
            0x4E => hit("new_private_tab", "Ctrl+Shift+N"),
            _ => None,
        },
        (false, false, true) => match vk {
            0x25 => hit("back", "Alt+Left"),
            0x27 => hit("forward", "Alt+Right"),
            _ => None,
        },
        (false, false, false) => match vk {
            0x74 => hit("reload", "F5"),
            0x7B => hit("devtools", "F12"),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(test)]
fn chrome_shortcut_action(vk: u32, ctrl: bool, shift: bool, alt: bool) -> Option<&'static str> {
    chrome_shortcut(vk, ctrl, shift, alt).map(|(action, _)| action)
}

/// True for every spelling of this machine's own loopback interface (the URL parser already turned `127.1`, `0x7f.1`
/// and friends into dotted form).
fn is_loopback_host(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".localhost") {
        return true;
    }
    let v4 = |ip: Ipv4Addr| ip.is_loopback() || ip.is_unspecified();
    if let Ok(ip) = h.parse::<Ipv4Addr>() {
        return v4(ip);
    }
    match h.trim_start_matches('[').trim_end_matches(']').parse::<Ipv6Addr>() {
        Ok(ip) => ip.is_loopback() || ip.is_unspecified() || ip.to_ipv4_mapped().is_some_and(v4),
        Err(_) => false,
    }
}

/// The one gate for everything the native page may open: http(s) and about:blank only, no credentials in the address,
/// and never Hivemind Desktop's own local server.
pub fn validate_native_browser_url(raw: &str, hmd_port: u16) -> Result<Url, String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > URL_MAX || s.chars().any(char::is_control) {
        return Err("that does not look like a valid web address".into());
    }
    let url: Url = s.parse().map_err(|_| "that does not look like a valid web address".to_string())?;
    match url.scheme() {
        "http" | "https" => {}
        "about" if url.as_str() == "about:blank" => return Ok(url),
        other => return Err(format!("only http:// and https:// pages can be opened in the built-in browser (not {other}:)")),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("addresses with an embedded user name or password are not allowed".into());
    }
    if url.port_or_known_default() == Some(hmd_port) && url.host_str().is_some_and(is_loopback_host) {
        return Err("blocked: the built-in browser can never open Hivemind Desktop's own local server".into());
    }
    Ok(url)
}

/// True when a sub-resource request (`fetch`, `img`, `script`, `ws`, etc.) targets Hivemind Desktop's own local server.
/// Allows all other `localhost` dev ports (`localhost:3000`, `5173`, etc.) and normal web / `blob:` / `data:` resources.
pub fn is_blocked_subresource_url(raw: &str, hmd_port: u16) -> bool {
    let Ok(url) = raw.trim().parse::<Url>() else { return false };
    match url.scheme() {
        "http" | "https" | "ws" | "wss" => url.port_or_known_default() == Some(hmd_port) && url.host_str().is_some_and(is_loopback_host),
        _ => false,
    }
}

// ==== Ad blocker rules — scoped, capped and checked in memory (GPU-12) ====

/// GPU-12: hard cap on scoped `WebResourceRequested` filter patterns (2 per domain). Never a global `*` filter.
const ADBLOCK_MAX_SCOPED_PATTERNS: usize = 250;
/// Largest domain list accepted from the host (EasyList / AdGuard imports); past the scoped cap they go through CDP.
const ADBLOCK_MAX_DOMAINS: usize = 5000;
const ADBLOCK_MAX_COSMETIC: usize = 1000;
const ADBLOCK_SELECTOR_MAX: usize = 200;
const ADBLOCK_HOST_MAX: usize = 253;
/// v2.6.1: what a blocked ad / tracker request gets: an empty success, not an error to retry on.
const ADBLOCK_BLOCKED_STATUS: i32 = 204;
const ADBLOCK_STYLE_ID: &str = "hmd-adblock-cosmetic";

/// The rules in force. Swapped whole under the write lock; request handlers only ever `try_read` it.
#[derive(Default)]
struct AdblockRules {
    /// Blocked hosts (a request host matches itself or any parent label suffix).
    domains: HashSet<String>,
    /// Pages on these sites (and their subdomains) are never filtered.
    allowlist: HashSet<String>,
    /// The scoped WebView2 filter patterns registered on every tab (<= ADBLOCK_MAX_SCOPED_PATTERNS).
    scoped: Vec<String>,
    /// CDP `Network.setBlockedURLs` patterns for domains past the scoped cap.
    overflow: Vec<String>,
    /// Ready-made CSS for the cosmetic `<style>` (built from validated selectors only).
    cosmetic_css: String,
    cosmetic_count: usize,
    /// macOS / Linux hook: WebKit content-rule-list JSON pushed by the host (`toWebKitContentRuleList`).
    webkit_rules: Option<Value>,
}

/// Ad & tracker blocker state shared (via `Arc`) with every tab's request handler.
#[derive(Default)]
pub struct Adblock {
    enabled: AtomicBool,
    cosmetic: AtomicBool,
    /// Requests answered with the empty 204 since launch.
    blocked: AtomicU64,
    /// Set once any tab received a CDP overflow list, so turning the list off clears it again.
    cdp_used: AtomicBool,
    rules: RwLock<AdblockRules>,
}

/// What `browser_native_configure({ adblock })` carries. Every field is re-validated here: patterns are built in Rust.
#[derive(serde::Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct AdblockConfig {
    enabled: bool,
    cosmetic_enabled: Option<bool>,
    domains: Vec<String>,
    allowlist: Vec<String>,
    cosmetic_selectors: Vec<String>,
    large_list_urls: Vec<String>,
    webkit_rules: Option<Value>,
}

/// A strict lower-case rule host (`ads.example.com`): letters, digits, `-` and `.`, a dotted TLD, never loopback.
fn clean_adblock_host(raw: &str) -> Option<String> {
    let h = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() || h.len() > ADBLOCK_HOST_MAX || !h.contains('.') || is_loopback_host(&h) {
        return None;
    }
    if !h.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.') {
        return None;
    }
    let labels: Vec<&str> = h.split('.').collect();
    if labels.iter().any(|l| l.is_empty() || l.len() > 63 || l.starts_with('-') || l.ends_with('-')) {
        return None;
    }
    let tld = labels.last()?;
    if tld.len() < 2 || !tld.chars().all(|c| c.is_ascii_lowercase()) {
        return None;
    }
    Some(h)
}

/// GPU-12: ONLY `https://<host>/*` + `https://*.<host>/*`, capped at `ADBLOCK_MAX_SCOPED_PATTERNS`.
fn scoped_adblock_patterns(domains: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for host in domains.iter().filter_map(|d| clean_adblock_host(d)) {
        if out.len() + 2 > ADBLOCK_MAX_SCOPED_PATTERNS {
            break;
        }
        out.push(format!("https://{host}/*"));
        out.push(format!("https://*.{host}/*"));
    }
    out
}

/// CDP `Network.setBlockedURLs` patterns (`*://<host>/*`, `*://*.<host>/*`) for hosts past the scoped cap.
fn cdp_blocked_url_patterns(domains: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for host in domains.iter().filter_map(|d| clean_adblock_host(d)) {
        out.push(format!("*://{host}/*"));
        out.push(format!("*://*.{host}/*"));
    }
    out
}

/// Accept a host-built CDP pattern only in the exact `*://<host>/*` / `*://*.<host>/*` shape.
fn clean_cdp_pattern(raw: &str) -> Option<String> {
    let body = raw.trim().strip_prefix("*://")?.strip_suffix("/*")?;
    let host = body.strip_prefix("*.").unwrap_or(body);
    let clean = clean_adblock_host(host)?;
    Some(if body.starts_with("*.") { format!("*://*.{clean}/*") } else { format!("*://{clean}/*") })
}

/// A plain CSS selector that is safe inside `<selector> { display: none !important; }`: no braces, `;`, `@`, `\`,
/// `<`, comments, `url(` / `expression(`, only allowlisted pseudo-class functions, balanced quotes and brackets.
fn clean_cosmetic_selector(raw: &str) -> Option<String> {
    let sel = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if sel.is_empty() || sel.len() > ADBLOCK_SELECTOR_MAX {
        return None;
    }
    if !sel.chars().all(|c| c.is_ascii_alphanumeric() || " #.-_[]=\"'^$*~|:(),>+".contains(c)) {
        return None;
    }
    let lower = sel.to_ascii_lowercase();
    if ["url(", "expression(", "image(", "javascript:", "/*", "*/"].iter().any(|b| lower.contains(b)) {
        return None;
    }
    const FUNCS: [&str; 8] = [":not(", ":is(", ":where(", ":has(", ":nth-child(", ":nth-of-type(", ":nth-last-child(", ":nth-last-of-type("];
    for (i, _) in lower.match_indices('(') {
        let head = &lower[..=i];
        if !FUNCS.iter().any(|f| head.ends_with(f)) {
            return None;
        }
    }
    let (mut paren, mut bracket, mut quote) = (0i32, 0i32, None::<char>);
    for c in sel.chars() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '(' => paren += 1,
            ')' => paren -= 1,
            '[' => bracket += 1,
            ']' => bracket -= 1,
            _ => {}
        }
        if paren < 0 || bracket < 0 {
            return None;
        }
    }
    if quote.is_some() || paren != 0 || bracket != 0 {
        return None;
    }
    // Every comma-separated part must carry a class / id / attribute outside :not(): a bare `*`, `body`, `html`,
    // `div` or `script` rule would hide whole pages, not ad slots.
    sel.split(',').all(selector_part_is_qualified).then_some(sel)
}

/// True when `part` has a `.class`, `#id` or `[attr]` anchor outside any `:not(...)`.
fn selector_part_is_qualified(part: &str) -> bool {
    let lower = part.to_ascii_lowercase();
    let mut rest = lower.as_str();
    let mut outside = String::new();
    while let Some(at) = rest.find(":not(") {
        outside.push_str(&rest[..at]);
        let mut depth = 0i32;
        let mut end = rest.len();
        for (i, c) in rest[at + 4..].char_indices() {
            match c {
                '(' => depth += 1,
                ')' => {
                    depth -= 1;
                    if depth == 0 {
                        end = at + 4 + i + 1;
                        break;
                    }
                }
                _ => {}
            }
        }
        rest = &rest[end..];
    }
    outside.push_str(rest);
    outside.contains(['.', '#', '['])
}

/// One `display: none` rule per selector, so one selector the engine does not know never voids the others.
fn cosmetic_css(selectors: &[String]) -> String {
    selectors.iter().map(|s| format!("{s} {{ display: none !important; }}")).collect::<Vec<_>>().join("\n")
}

/// `host` equals an entry or is a subdomain of one (label-aligned suffix walk, no regex on request URLs).
fn host_in(host: &str, set: &HashSet<String>) -> bool {
    if set.is_empty() {
        return false;
    }
    let mut cand = host;
    loop {
        if set.contains(cand) {
            return true;
        }
        match cand.find('.') {
            Some(i) => cand = &cand[i + 1..],
            None => return false,
        }
    }
}

/// True when the page's own site is on the allowlist (its subdomains too).
fn adblock_site_allowed(rules: &AdblockRules, page_url: &str) -> bool {
    Url::parse(page_url).ok().and_then(|u| u.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase())).is_some_and(|h| host_in(&h, &rules.allowlist))
}

/// GPU-12 request check. Pure and in-memory: no lock, IPC, HTTP or CDP. Top-level documents, non-http(s), loopback
/// and allowlisted pages are never blocked; WebView2's loose glob match is re-checked against the real host here.
fn adblock_decision(rules: &AdblockRules, url: &str, page_url: &str, is_document: bool) -> bool {
    if is_document {
        return false;
    }
    let Ok(u) = Url::parse(url) else { return false };
    if !matches!(u.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = u.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()) else { return false };
    if is_loopback_host(&host) || adblock_site_allowed(rules, page_url) {
        return false;
    }
    host_in(&host, &rules.domains)
}

/// Build the rules from a host config (every field validated; nothing from the host is used verbatim).
fn build_adblock_rules(cfg: &AdblockConfig) -> AdblockRules {
    let mut seen = HashSet::new();
    let domains: Vec<String> = cfg.domains.iter().filter_map(|d| clean_adblock_host(d)).filter(|d| seen.insert(d.clone())).take(ADBLOCK_MAX_DOMAINS).collect();
    let scoped = scoped_adblock_patterns(&domains);
    let mut overflow = cdp_blocked_url_patterns(&domains[(scoped.len() / 2).min(domains.len())..]);
    let mut known: HashSet<String> = overflow.iter().cloned().collect();
    for p in cfg.large_list_urls.iter().filter_map(|p| clean_cdp_pattern(p)) {
        if overflow.len() >= ADBLOCK_MAX_DOMAINS * 2 {
            break;
        }
        if known.insert(p.clone()) {
            overflow.push(p);
        }
    }
    let mut seen_sel = HashSet::new();
    let selectors: Vec<String> = cfg.cosmetic_selectors.iter().filter_map(|s| clean_cosmetic_selector(s)).filter(|s| seen_sel.insert(s.clone())).take(ADBLOCK_MAX_COSMETIC).collect();
    AdblockRules {
        domains: domains.into_iter().collect(),
        allowlist: cfg.allowlist.iter().filter_map(|d| clean_adblock_host(d)).collect(),
        scoped,
        overflow,
        cosmetic_css: cosmetic_css(&selectors),
        cosmetic_count: selectors.len(),
        webkit_rules: cfg.webkit_rules.clone().filter(Value::is_array),
    }
}

/// Page script that adds, updates or removes the single `<style id="hmd-adblock-cosmetic">` (CSS travels as a JSON
/// string, never spliced into code).
fn cosmetic_apply_js(css: Option<&str>) -> String {
    let arg = css.filter(|c| !c.is_empty()).map(|c| Value::String(c.to_string()).to_string()).unwrap_or_else(|| "null".into());
    format!(
        "(function(c){{try{{var id='{ADBLOCK_STYLE_ID}';var put=function(){{var o=document.getElementById(id);if(!c){{if(o)o.remove();return;}}if(!o){{o=document.createElement('style');o.id=id;(document.head||document.documentElement).appendChild(o);}}if(o.textContent!==c)o.textContent=c;}};put();if(c&&document.readyState==='loading')document.addEventListener('DOMContentLoaded',put,{{once:true}});}}catch(e){{}}}})({arg});"
    )
}

/// What one page should get right now: (cosmetic CSS or None, CDP overflow list). Non-blocking (`try_read`).
fn adblock_page_plan(ab: &Adblock, page_url: &str) -> Option<(Option<String>, Vec<String>)> {
    let rules = ab.rules.try_read().ok()?;
    // Only real web pages; loopback pages (local dev servers, our own UI) are always exempt, like the network rules.
    let web = Url::parse(page_url).ok().is_some_and(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some_and(|h| !is_loopback_host(h)));
    let on = ab.enabled.load(Ordering::Relaxed) && web && !adblock_site_allowed(&rules, page_url);
    let css = (on && ab.cosmetic.load(Ordering::Relaxed) && !rules.cosmetic_css.is_empty()).then(|| rules.cosmetic_css.clone());
    let overflow = if on { rules.overflow.clone() } else { Vec::new() };
    Some((css, overflow))
}

/// Apply the cosmetic style + (Windows) the CDP overflow list to one page. Everything here is fire-and-forget.
fn apply_adblock_to_page(view: &Webview, ab: &Arc<Adblock>, page_url: &str, cosmetic: bool, network: bool) {
    let Some((css, overflow)) = adblock_page_plan(ab, page_url) else { return };
    if cosmetic {
        let _ = view.eval(cosmetic_apply_js(css.as_deref()));
    }
    #[cfg(windows)]
    if network && (!overflow.is_empty() || ab.cdp_used.load(Ordering::Relaxed)) {
        ab.cdp_used.store(true, Ordering::Relaxed);
        let _ = with_core(view, move |_, core| push_blocked_urls(core, &overflow));
    }
    #[cfg(not(windows))]
    let _ = (network, overflow); // WebKit engines enforce the compiled content-rule list instead (see `webkit_rules`).
}

/// A site icon the UI may load itself: http(s) only, and never from our own server.
fn favicon_url(raw: &str, hmd_port: u16) -> Option<String> {
    validate_native_browser_url(raw, hmd_port).ok().filter(|u| matches!(u.scheme(), "http" | "https")).map(|u| u.to_string())
}

// ==== Agent rules — tab names, actions, keys and what an approval covers (BRW-04) ====

/// Agent-driven tabs are always named `agent-<suffix>`, so an agent can never steer one of the user's own tabs.
const AGENT_TAB_PREFIX: &str = "agent-";
/// The only things an agent may do in its tab (no eval, no downloads, no arbitrary CDP).
const AGENT_ACTIONS: &[&str] = &["click", "type", "press_key", "scroll", "wait", "navigate", "snapshot"];
const AGENT_SELECTOR_MAX: usize = 512;
const AGENT_TEXT_MAX: usize = 4000;
const AGENT_SCROLL_MAX: f64 = 10_000.0;
const AGENT_WAIT_MAX_MS: u64 = 5000;
const AGENT_WAIT_DEFAULT_MS: u64 = 1000;

/// A tab id an agent may drive: a valid tab id that starts with `agent-` and has something after it.
fn validate_agent_tab_id(raw: &str) -> Result<String, String> {
    let id = validate_tab_id(Some(raw))?;
    if id.len() > AGENT_TAB_PREFIX.len() && id.starts_with(AGENT_TAB_PREFIX) {
        Ok(id)
    } else {
        Err("agents can only drive their own agent- tabs".into())
    }
}

/// Private (incognito) tabs are never readable or drivable by an agent.
fn agent_tab_allowed(id: &str, private: &HashSet<String>) -> Result<(), String> {
    if private.contains(id) {
        Err("private tabs are never available to agents".into())
    } else {
        Ok(())
    }
}

fn parse_agent_action(raw: &str) -> Result<&'static str, String> {
    let want = raw.trim().to_ascii_lowercase();
    AGENT_ACTIONS.iter().copied().find(|a| *a == want).ok_or_else(|| "unsupported agent browser action".to_string())
}

/// One allowlisted key an agent may press.
#[derive(Clone, Copy, Debug, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct AgentKey {
    key: &'static str,
    code: &'static str,
    vk: u32,
    text: Option<&'static str>,
}

fn agent_key(raw: &str) -> Option<AgentKey> {
    let k = |key, code, vk, text| Some(AgentKey { key, code, vk, text });
    match raw.trim() {
        "Enter" => k("Enter", "Enter", 13, Some("\r")),
        "Escape" => k("Escape", "Escape", 27, None),
        "Tab" => k("Tab", "Tab", 9, None),
        "Backspace" => k("Backspace", "Backspace", 8, None),
        "ArrowDown" => k("ArrowDown", "ArrowDown", 40, None),
        "ArrowUp" => k("ArrowUp", "ArrowUp", 38, None),
        "Space" => k(" ", "Space", 32, Some(" ")),
        _ => None,
    }
}

/// A CSS selector for `document.querySelector`; a bare snapshot ref number (`17`) becomes `[data-hmd-ref="17"]`.
fn agent_selector(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("a selector is required for this action".into());
    }
    if (1..=6).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(format!("[data-hmd-ref=\"{s}\"]"));
    }
    if s.chars().count() > AGENT_SELECTOR_MAX || s.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') {
        return Err("that selector is not allowed".into());
    }
    Ok(s.to_string())
}

/// A JSON string literal: the ONLY way user text or selectors are ever embedded into page JavaScript.
#[cfg_attr(not(windows), allow(dead_code))]
fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

fn clamp_agent_scroll(v: Option<f64>) -> f64 {
    match v {
        Some(v) if v.is_finite() => v.clamp(-AGENT_SCROLL_MAX, AGENT_SCROLL_MAX),
        _ => 0.0,
    }
}

fn clamp_agent_wait_ms(v: Option<f64>) -> u64 {
    match v {
        Some(v) if v.is_finite() => v.clamp(0.0, AGENT_WAIT_MAX_MS as f64) as u64,
        _ => AGENT_WAIT_DEFAULT_MS,
    }
}

fn check_agent_text(raw: Option<&str>) -> Result<String, String> {
    let text = raw.unwrap_or("");
    if text.is_empty() {
        return Err("text is required for the type action".into());
    }
    if text.chars().count() > AGENT_TEXT_MAX {
        return Err(format!("text is limited to {AGENT_TEXT_MAX} characters"));
    }
    Ok(text.to_string())
}

/// A sensitive key press / line break the user was asked about: its exact kind and target (page load, focused element
/// and the control it would activate, see `AGENT_SUBMIT_JS`).
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct AgentApproval {
    kind: String,
    target: String,
}

/// The approval an agent step arrives with.
#[derive(Clone, Debug, Default, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct AgentGrant {
    approved: bool,
    kind: Option<String>,
    /// The page the user was asked about, when the server asked before the native check ran.
    page_url: Option<String>,
}

/// Same page, ignoring only the `#fragment`.
#[cfg_attr(not(windows), allow(dead_code))]
fn same_page(a: &str, b: &str) -> bool {
    let clean = |s: &str| Url::parse(s).ok().map(|mut u| {
        u.set_fragment(None);
        u
    });
    matches!((clean(a), clean(b)), (Some(a), Some(b)) if a == b)
}

/// May a key press / line break classified as `now` on page `href` go through? Nothing sensitive: yes. Otherwise the
/// approval must be for exactly this kind AND still fit: the page the server asked about, or the very target our own
/// `needsApproval` answer named. A navigation, a moved focus or a changed button voids it.
#[cfg_attr(not(windows), allow(dead_code))]
fn grant_covers(now: &AgentApproval, href: &str, grant: &AgentGrant, asked: Option<&AgentApproval>) -> bool {
    if now.kind.is_empty() {
        return true;
    }
    if !grant.approved || grant.kind.as_deref() != Some(now.kind.as_str()) {
        return false;
    }
    match grant.page_url.as_deref() {
        Some(url) => same_page(url, href),
        None => asked == Some(now),
    }
}

/// How a key can activate something: "enter" (Enter and NumpadEnter: buttons, links and a form's default submit),
/// "space" (the focused control only), or None.
#[cfg_attr(not(windows), allow(dead_code))]
fn activating_key(k: &AgentKey) -> Option<&'static str> {
    match (k.key, k.code) {
        ("Enter", _) | (_, "Enter" | "NumpadEnter") => Some("enter"),
        (" ", _) | (_, "Space") => Some("space"),
        _ => None,
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn has_line_break(text: &str) -> bool {
    text.contains(['\n', '\r'])
}

/// CDP input is trusted input (`isTrusted`), so an agent must never click / type / press while our own overlay menu is
/// open in that page.
#[cfg_attr(not(windows), allow(dead_code))]
fn menu_open_in(active: &Option<(String, String)>, tab_id: &str) -> bool {
    active.as_ref().is_some_and(|(t, _)| t == tab_id)
}

/// One fully validated agent step (everything checked before any page is touched).
#[derive(Debug, PartialEq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum AgentStep {
    Navigate(Url),
    Click { sel: String, approved: bool, approved_kind: Option<String> },
    Type { sel: String, text: String, grant: AgentGrant },
    PressKey { key: AgentKey, grant: AgentGrant },
    Scroll { dx: f64, dy: f64 },
    Wait { ms: u64, sel: Option<String> },
    Snapshot,
}

/// Raw arguments of one agent action as they arrive from the UI.
#[derive(Default)]
struct AgentArgs<'a> {
    selector: Option<&'a str>,
    text: Option<&'a str>,
    key: Option<&'a str>,
    dx: Option<f64>,
    dy: Option<f64>,
    ms: Option<f64>,
    url: Option<&'a str>,
    approved_sensitive: bool,
    approved_sensitive_kind: Option<&'a str>,
}

fn normalize_approved_kind(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some("password" | "download" | "purchase") => raw.map(|s| s.trim().to_string()),
        _ => None,
    }
}

fn agent_step(action: &str, a: &AgentArgs, hmd_port: u16) -> Result<AgentStep, String> {
    let sel = || agent_selector(a.selector.unwrap_or(""));
    let approved_kind = normalize_approved_kind(a.approved_sensitive_kind);
    let grant = || AgentGrant { approved: a.approved_sensitive, kind: approved_kind.clone(), page_url: a.url.map(str::to_string) };
    Ok(match action {
        "navigate" => {
            let url = validate_native_browser_url(a.url.unwrap_or(""), hmd_port)?;
            if !matches!(url.scheme(), "http" | "https") {
                return Err("agents can only open http:// and https:// pages".into());
            }
            AgentStep::Navigate(url)
        }
        "click" => AgentStep::Click { sel: sel()?, approved: a.approved_sensitive, approved_kind },
        "type" => AgentStep::Type { sel: sel()?, text: check_agent_text(a.text)?, grant: grant() },
        "press_key" => AgentStep::PressKey {
            key: agent_key(a.key.unwrap_or("")).ok_or_else(|| "that key is not allowed".to_string())?,
            grant: grant(),
        },
        "scroll" => AgentStep::Scroll { dx: clamp_agent_scroll(a.dx), dy: clamp_agent_scroll(a.dy) },
        "wait" => AgentStep::Wait {
            ms: clamp_agent_wait_ms(a.ms),
            sel: match a.selector.map(str::trim).filter(|s| !s.is_empty()) {
                Some(s) => Some(agent_selector(s)?),
                None => None,
            },
        },
        "snapshot" => AgentStep::Snapshot,
        _ => return Err("unsupported agent browser action".into()),
    })
}

// ==== Popups, page place, zoom, and messages sent by a page ====
#[derive(Debug, PartialEq)]
enum Popup {
    /// Unsafe address or blocked by popup policy: nothing opens.
    Deny,
    /// A controlled, tracked pop-up window (`browser-popup-<n>`) keeping `window.opener` for sign-in flows.
    Window,
    /// A plain "open in a new tab" link: the UI opens a real tab for it.
    NewTab(Url),
}

/// Sign-in pages that report back to the page that opened them through `window.opener`.
fn is_sign_in_page(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let path = url.path();
    matches!(host.as_str(), "accounts.google.com" | "login.microsoftonline.com" | "login.live.com" | "appleid.apple.com")
        || (host == "github.com" && path.starts_with("/login"))
        || path.contains("/oauth2/")
        || path.contains("/oauth/")
}

/// `sized` = the page asked for a window of its own size or position (window.open with features).
fn popup_policy(raw: &str, sized: bool, hmd_port: u16, mode: PopupPolicyMode) -> Popup {
    if raw.is_empty() || raw == "about:blank" {
        return match mode {
            PopupPolicyMode::Block => Popup::Deny,
            PopupPolicyMode::SigninOnly | PopupPolicyMode::Allow => Popup::Window,
        };
    }
    match validate_native_browser_url(raw, hmd_port) {
        Err(_) => Popup::Deny,
        Ok(url) if is_sign_in_page(&url) => Popup::Window,
        Ok(_url) if sized => match mode {
            PopupPolicyMode::Block => Popup::Deny,
            PopupPolicyMode::SigninOnly | PopupPolicyMode::Allow => Popup::Window,
        },
        Ok(url) => Popup::NewTab(url),
    }
}

/// A cleaned-up place for the page (logical px): finite, at least 1x1; `tiny` = too small to show.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Place {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    tiny: bool,
}

fn clean_bounds(x: f64, y: f64, width: f64, height: f64) -> Place {
    let pos = |v: f64| if v.is_finite() { v.clamp(-32_000.0, 32_000.0) } else { 0.0 };
    let side = |v: f64| if v.is_finite() { v.clamp(1.0, 32_000.0) } else { 1.0 };
    let (w, h) = (side(width), side(height));
    Place { x: pos(x), y: pos(y), w, h, tiny: w < MIN_SIDE || h < MIN_SIDE }
}

/// Unified zoom clamp (25% ..= 500%, matching browser_tabs.js).
fn clean_zoom(z: f64) -> f64 {
    if z.is_finite() {
        z.clamp(0.25, 5.0)
    } else {
        1.0
    }
}

/// Camera-lens optical scale (Left Alt+Scroll): 1.0x ..= 3.0x.
fn clean_lens_scale(v: f64) -> f64 {
    if v.is_finite() {
        (v.clamp(1.0, 3.0) * 100.0).round() / 100.0
    } else {
        1.0
    }
}

fn gen_menu_nonce() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::fill(&mut bytes);
    let mut out = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum MenuWebMsg {
    Pick { level: usize, index: usize },
    Hover { level: usize, index: usize },
    Close,
}

fn parse_level_index(s: &str) -> Option<(usize, usize)> {
    let (l, i) = s.split_once(':')?;
    let level: usize = l.parse().ok()?;
    let index: usize = i.parse().ok()?;
    if level > 8 || index > 256 {
        return None;
    }
    Some((level, index))
}

/// Verify `hmd_menu_pick:<nonce>:<level>:<index>`, `hmd_menu_hover:<nonce>:<level>:<index>`,
/// or `hmd_menu_close:<nonce>`. Pick and Close consume the single-use nonce; Hover verifies without consuming.
fn verify_menu_msg(active: &mut Option<(String, String)>, tab_id: &str, msg: &str) -> Option<MenuWebMsg> {
    if let Some(rest) = msg.strip_prefix("hmd_menu_pick:") {
        let (nonce, coords) = rest.split_once(':')?;
        let (level, index) = parse_level_index(coords)?;
        let matches = active.as_ref().is_some_and(|(t, n)| t == tab_id && n == nonce);
        if !matches {
            return None;
        }
        *active = None;
        return Some(MenuWebMsg::Pick { level, index });
    }
    if let Some(rest) = msg.strip_prefix("hmd_menu_hover:") {
        let (nonce, coords) = rest.split_once(':')?;
        let (level, index) = parse_level_index(coords)?;
        let matches = active.as_ref().is_some_and(|(t, n)| t == tab_id && n == nonce);
        if !matches {
            return None;
        }
        return Some(MenuWebMsg::Hover { level, index });
    }
    if let Some(nonce) = msg.strip_prefix("hmd_menu_close:") {
        let matches = active.as_ref().is_some_and(|(t, n)| t == tab_id && n == nonce);
        if !matches {
            return None;
        }
        *active = None;
        return Some(MenuWebMsg::Close);
    }
    None
}

/// v1.3.31 hardware modifier gate for lens messages: pages can NEVER zoom unless the user physically holds the bind.
/// Wheel steps = Left Alt alone (`VK_LMENU`; Right Alt / AltGr, Ctrl and Shift all up, so Shift+Wheel stays sideways
/// scroll); reset = Ctrl+Shift+0.
fn lens_keys_held(cmd: &str, ctrl: bool, shift: bool, left_alt: bool, right_alt: bool) -> bool {
    match cmd {
        "hmd_lens:in" | "hmd_lens:out" => left_alt && !right_alt && !ctrl && !shift,
        "hmd_lens:reset" => shift && ctrl,
        _ => false,
    }
}

fn step_lens_scale(cur: f64, cmd: &str) -> Option<f64> {
    let base = clean_lens_scale(cur);
    match cmd {
        "hmd_lens:in" => Some(clean_lens_scale(base + 0.15)),
        "hmd_lens:out" => Some(clean_lens_scale(base - 0.15)),
        "hmd_lens:reset" => Some(1.0),
        _ => None,
    }
}

/// The per-document token of `page_state_init.js` (base-36 letters and digits).
fn clean_page_doc(v: &Value) -> Option<&str> {
    v.get("doc")?.as_str().filter(|d| !d.is_empty() && d.len() <= 40 && d.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// A finite number in `0 ..= max` (else nothing).
fn clean_page_num(v: &Value, key: &str, max: f64) -> Option<f64> {
    v.get(key).and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0 && *n <= max)
}

/// v1.3.12 page memory: `hmd_page_state:{json}` / `hmd_page_hello:{json}` from `page_state_init.js` -> a clean
/// `page_state` / `page_hello` event for Hivemind's own page. Pages are untrusted: every field is re-built from
/// checked values, anything else is dropped. `None` = not a page-memory message (or junk).
fn parse_page_msg(msg: &str) -> Option<Value> {
    let (kind, rest) = if let Some(r) = msg.strip_prefix("hmd_page_state:") {
        ("page_state", r)
    } else if let Some(r) = msg.strip_prefix("hmd_page_hello:") {
        ("page_hello", r)
    } else {
        return None;
    };
    if rest.len() > PAGE_MSG_MAX {
        return None;
    }
    let v: Value = serde_json::from_str(rest).ok()?;
    let doc = clean_page_doc(&v)?;
    let url = v
        .get("url")?
        .as_str()
        .filter(|u| u.len() <= URL_MAX)
        .and_then(|u| Url::parse(u).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https"))?;
    if kind == "page_hello" {
        return Some(json!({ "kind": kind, "doc": doc, "url": url.as_str() }));
    }
    let mid = v
        .get("mid")
        .and_then(Value::as_str)
        .filter(|m| m.len() == 11 && m.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
        .unwrap_or("");
    Some(json!({
        "kind": kind,
        "doc": doc,
        "url": url.as_str(),
        "t": clean_page_num(&v, "t", PAGE_MEDIA_MAX_S),
        "d": clean_page_num(&v, "d", PAGE_MEDIA_MAX_S),
        "ended": v.get("ended").and_then(Value::as_bool).unwrap_or(false),
        "sx": clean_page_num(&v, "sx", PAGE_SCROLL_MAX_PX).map(f64::round),
        "sy": clean_page_num(&v, "sy", PAGE_SCROLL_MAX_PX).map(f64::round),
        "mid": mid,
    }))
}

/// v1.3.12 page memory: the host's restore plan `{doc, t, sx, sy}` -> the script that hands it to the page.
/// Only checked numbers and the document token ever reach the page.
fn is_trusted_google_source(url: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(url) else { return false };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else { return false };
    let h = host.to_ascii_lowercase();
    h == "google.com"
        || h.ends_with(".google.com")
        || h == "youtube.com"
        || h.ends_with(".youtube.com")
        || h == "gmail.com"
        || h.ends_with(".gmail.com")
}

fn is_trusted_google_avatar(url: &str) -> bool {
    if url.is_empty() {
        return true;
    }
    if url.len() > 2048 {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else { return false };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else { return false };
    let h = host.to_ascii_lowercase();
    h == "googleusercontent.com" || h.ends_with(".googleusercontent.com") || h.ends_with(".ggpht.com")
}

/// v1.3.16: validate a live Google profile badge update from top-level Google/YouTube/Gmail pages only.
fn parse_google_profile_msg(msg: &str, source_url: &str) -> Option<Value> {
    let rest = msg.strip_prefix("hmd_google_profile:")?;
    if rest.len() > 4096 || !is_trusted_google_source(source_url) {
        return None;
    }
    let v: Value = serde_json::from_str(rest).ok()?;
    let signed_in = v.get("signedIn").and_then(Value::as_bool)?;
    if !signed_in {
        return Some(json!({
            "kind": "google_profile",
            "signedIn": false,
            "name": "",
            "email": "",
            "avatarUrl": "",
        }));
    }
    let avatar = v.get("avatarUrl").and_then(Value::as_str).unwrap_or("").trim();
    if !is_trusted_google_avatar(avatar) {
        return None;
    }
    let name: String = v.get("name").and_then(Value::as_str).unwrap_or("").trim().chars().take(120).collect();
    let email: String = v.get("email").and_then(Value::as_str).unwrap_or("").trim().chars().take(160).collect();
    Some(json!({
        "kind": "google_profile",
        "signedIn": true,
        "name": name,
        "email": email,
        "avatarUrl": avatar,
    }))
}

/// v1.3.16: build safe 1-click autofill JS for visible username/email + password inputs on the active page.
fn autofill_js(query: &str) -> Option<String> {
    if query.len() > 4096 {
        return None;
    }
    let v: Value = serde_json::from_str(query).ok()?;
    let user = v.get("username").and_then(Value::as_str).unwrap_or("");
    let pass = v.get("password").and_then(Value::as_str).unwrap_or("");
    let expected_origin = v.get("expectedOrigin").and_then(Value::as_str).unwrap_or("");
    if user.is_empty() && pass.is_empty() {
        return None;
    }
    let u_json = serde_json::to_string(user).ok()?;
    let p_json = serde_json::to_string(pass).ok()?;
    let o_json = serde_json::to_string(expected_origin).ok()?;
    Some(format!(
        r#"(function(){{try{{var u={u_json},p={p_json},exp={o_json};if(exp&&location.origin!==exp)return;var setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');var setVal=function(el,val){{if(!el)return;el.focus();if(setter&&setter.set)setter.set.call(el,val);else el.value=val;el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));}};var vis=function(el){{if(!el||el.disabled||el.readOnly)return false;var r=el.getBoundingClientRect();return r.width>10&&r.height>10&&getComputedStyle(el).visibility!=='hidden';}};var pws=[].slice.call(document.querySelectorAll('input[type="password"]')).filter(vis);var pw=pws[0]||null;var scope=(pw&&pw.form)||document;var users=[].slice.call(scope.querySelectorAll('input[type="email"],input[type="text"],input[type="tel"],input:not([type])')).filter(function(el){{if(!vis(el))return false;if(pw&&el===pw)return false;var t=(el.name+' '+el.id+' '+(el.autocomplete||'')+' '+(el.placeholder||'')).toLowerCase();return !/(search|query|captcha|otp|code|searchbox)/.test(t);}});var userEl=null;if(pw&&users.length){{for(var i=users.length-1;i>=0;i--){{if(users[i].compareDocumentPosition(pw)&Node.DOCUMENT_POSITION_FOLLOWING){{userEl=users[i];break;}}}}}}if(!userEl)userEl=users[0]||null;if(u&&userEl)setVal(userEl,u);if(p&&pw)setVal(pw,p);}}catch{{}}}})();"#,
    ))
}

fn page_restore_js(query: &str) -> Option<String> {
    if query.len() > 512 {
        return None;
    }
    let v: Value = serde_json::from_str(query).ok()?;
    let plan = json!({
        "doc": clean_page_doc(&v)?,
        "t": clean_page_num(&v, "t", PAGE_MEDIA_MAX_S).unwrap_or(0.0),
        "sx": clean_page_num(&v, "sx", PAGE_SCROLL_MAX_PX).unwrap_or(0.0).round(),
        "sy": clean_page_num(&v, "sy", PAGE_SCROLL_MAX_PX).unwrap_or(0.0).round(),
    });
    Some(format!("try {{ window.__hmdPageState && window.__hmdPageState.restore({plan}); }} catch {{}}"))
}

fn origin_of(raw: &str) -> Option<String> {
    let u: Url = raw.trim().parse().ok()?;
    if !matches!(u.scheme(), "http" | "https") {
        return None;
    }
    Some(u.origin().ascii_serialization())
}

fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let at = |i: usize| u32::from(c.get(i).copied().unwrap_or(0));
        let n = (at(0) << 16) | (at(1) << 8) | at(2);
        for i in 0..4 {
            out.push(if i <= c.len() { ABC[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    out
}

// ==== Tab state — which page is open, in front and shown ====

/// Only Hivemind's own page may drive the browser (second lock behind the capability file).
fn only_host(caller: &Webview) -> Result<(), String> {
    if caller.label() == HOST {
        Ok(())
    } else {
        Err("only the main window can use the built-in browser".into())
    }
}

fn own_port(app: &AppHandle) -> Result<u16, String> {
    app.state::<Shell>().endpoint.lock().ok().and_then(|g| g.as_ref().map(|e| e.0)).ok_or_else(|| "local server not ready".to_string())
}

fn active_tab(app: &AppHandle) -> Option<String> {
    app.state::<NativeBrowser>().active_tab.lock().ok().and_then(|g| g.clone())
}

/// Make `id` the tab in front; returns the one before it.
fn set_active(app: &AppHandle, id: Option<&str>) -> Option<String> {
    let st = app.state::<NativeBrowser>();
    let mut slot = st.active_tab.lock().ok()?;
    std::mem::replace(&mut *slot, id.map(str::to_string))
}

fn is_open(app: &AppHandle, id: &str) -> bool {
    app.state::<NativeBrowser>().open_tabs.lock().is_ok_and(|t| t.iter().any(|x| x == id))
}

/// Reserve a place for a tab's page (false = it already has one).
fn reserve(tabs: &mut Vec<String>, id: &str) -> Result<bool, String> {
    if tabs.iter().any(|x| x == id) {
        return Ok(false);
    }
    if tabs.len() >= MAX_LIVE_TABS {
        return Err(format!("at most {MAX_LIVE_TABS} tabs can be open at once"));
    }
    tabs.push(id.to_string());
    Ok(true)
}

fn forget(app: &AppHandle, id: &str) {
    if let Ok(mut tabs) = app.state::<NativeBrowser>().open_tabs.lock() {
        tabs.retain(|x| x != id);
    }
    if let Ok(mut private) = app.state::<NativeBrowser>().private_tabs.lock() {
        private.remove(id);
    }
    if let Ok(mut approvals) = app.state::<NativeBrowser>().agent_approvals.lock() {
        approvals.remove(id);
    }
}

/// Reject agent access to a private tab (checked against the live private-tab set).
fn agent_tab_check(app: &AppHandle, id: &str) -> Result<(), String> {
    let st = app.state::<NativeBrowser>();
    let private = st.private_tabs.lock().map_err(|_| "the built-in browser is not available".to_string())?;
    agent_tab_allowed(id, &private)
}

fn tab_view(app: &AppHandle, id: &str) -> Option<Webview> {
    tab_label(id).ok().and_then(|label| app.get_webview(&label))
}

/// The page of `tab_id`, or of the active tab when none is named.
fn page(app: &AppHandle, tab_id: Option<&str>) -> Result<Webview, String> {
    let id = match tab_id {
        Some(id) => Some(validate_tab_id(Some(id))?),
        None => active_tab(app),
    };
    id.and_then(|id| tab_view(app, &id)).ok_or_else(|| "no page is open".to_string())
}

/// Hide the page of a tab that is no longer in front (its page memory is flushed first).
fn hide_tab(app: &AppHandle, id: Option<String>) {
    if let Some(view) = id.and_then(|id| tab_view(app, &id)) {
        let _ = view.eval(PAGE_STATE_FLUSH_JS);
        let _ = view.hide();
    }
}

/// Send one page event to Hivemind's own page, marked with the tab it came from.
fn emit(app: &AppHandle, tab_id: &str, mut payload: Value) {
    payload["tabId"] = json!(tab_id);
    let _ = app.emit_to(HOST, EVENT, payload);
}

/// v2.6.1 (BRW-11): is this page painted? A fullscreen page always is; a hide that came meanwhile waits in `wanted`.
fn page_on_screen(wanted: bool, tiny: bool, fullscreen: bool) -> bool {
    fullscreen || (wanted && !tiny)
}

/// v2.6.1 (BRW-11): only a hide that says so (a dialog, the panel left the screen) ends monitor fullscreen. Entering
/// fullscreen reflows Hivemind's own page, whose overlay checks may ask for a plain hide before it knows about fullscreen.
fn hide_ends_fullscreen(visible: bool, exit_fullscreen: Option<bool>) -> bool {
    !visible && exit_fullscreen == Some(true)
}

/// v2.6.1 (BRW-11): only the tab in front may take the monitor, never a background (agent) tab.
fn may_fill_monitor(active: Option<&str>, tab_id: &str) -> bool {
    active == Some(tab_id)
}

/// Show or hide the active tab's page to match what the UI wants and whether there is room for it.
fn apply_visible(app: &AppHandle, view: &Webview) -> Result<(), String> {
    let st = app.state::<NativeBrowser>();
    let full = st.fullscreen_tab.lock().ok().and_then(|g| g.clone()).is_some_and(|id| tab_view(app, &id).is_some_and(|v| v.label() == view.label()));
    let on = page_on_screen(st.wanted.load(Ordering::SeqCst), st.tiny.load(Ordering::SeqCst), full);
    let done = if on { view.show() } else { view.hide() };
    done.map_err(|e| e.to_string())
}

/// Remember where the docked stage goes (never called with monitor fullscreen rects).
fn note_bounds(app: &AppHandle, p: Place) {
    let st = app.state::<NativeBrowser>();
    st.tiny.store(p.tiny, Ordering::SeqCst);
    if let Ok(mut last) = st.last_bounds.lock() {
        *last = Some(p);
    };
}

fn place_rect(app: &AppHandle, view: &Webview, p: Place, save: bool) -> Result<(), String> {
    if save {
        note_bounds(app, p);
    } else {
        app.state::<NativeBrowser>().tiny.store(p.tiny, Ordering::SeqCst);
    }
    view.set_bounds(Rect { position: LogicalPosition::new(p.x, p.y).into(), size: LogicalSize::new(p.w, p.h).into() }).map_err(|e| e.to_string())?;
    apply_visible(app, view)
}

fn place(app: &AppHandle, view: &Webview, p: Place) -> Result<(), String> {
    place_rect(app, view, p, true)
}

// ==== WebView2 objects — reached only on the UI thread that owns them ====
#[cfg(windows)]
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2Controller, ICoreWebView2Deferral, ICoreWebView2DownloadOperation,
    ICoreWebView2DownloadStartingEventArgs,
};

#[cfg(windows)]
struct ActiveDownload {
    op: ICoreWebView2DownloadOperation,
    args: Option<ICoreWebView2DownloadStartingEventArgs>,
    deferral: Option<ICoreWebView2Deferral>,
    tab_id: String,
    name: String,
    url: String,
    path: String,
}

#[cfg(windows)]
std::thread_local! {
    /// Active & pending-confirmation WebView2 downloads owned strictly by the Windows UI STA thread.
    static ACTIVE_DOWNLOADS: std::cell::RefCell<HashMap<String, ActiveDownload>> = std::cell::RefCell::new(HashMap::new());
}

/// Run `f` with the page's WebView2 objects on the UI thread.
#[cfg(windows)]
fn with_core(view: &Webview, f: impl FnOnce(&ICoreWebView2Controller, &ICoreWebView2) + Send + 'static) -> Result<(), String> {
    view.with_webview(move |wv| {
        let controller = wv.controller();
        // SAFETY: COM call on the UI thread that owns this controller.
        if let Ok(core) = unsafe { controller.CoreWebView2() } {
            f(&controller, &core);
        }
    })
    .map_err(|e| e.to_string())
}

// ==== Security and downloads — address checks, blocked requests and one download handler ====
/// Apply tracking prevention level on a single `ICoreWebView2` profile.
#[cfg(windows)]
unsafe fn apply_tracking_level_core(core: &ICoreWebView2, level: TrackingLevel) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Profile3, ICoreWebView2_13, COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_BALANCED,
        COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_BASIC, COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_NONE,
        COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_STRICT,
    };
    use windows::core::Interface;
    if let Ok(core13) = core.cast::<ICoreWebView2_13>() {
        if let Ok(profile) = core13.Profile() {
            if let Ok(profile3) = profile.cast::<ICoreWebView2Profile3>() {
                let _ = match level {
                    TrackingLevel::None => profile3.SetPreferredTrackingPreventionLevel(COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_NONE),
                    TrackingLevel::Basic => profile3.SetPreferredTrackingPreventionLevel(COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_BASIC),
                    TrackingLevel::Balanced => profile3.SetPreferredTrackingPreventionLevel(COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_BALANCED),
                    TrackingLevel::Strict => profile3.SetPreferredTrackingPreventionLevel(COREWEBVIEW2_TRACKING_PREVENTION_LEVEL_STRICT),
                };
            }
        }
    }
}

/// Attach sub-frame navigation guard + sub-resource loopback isolation + single native download handler.
/// Applied to EVERY `browser-tab-*` AND every controlled `browser-popup-*`.
#[cfg(windows)]
unsafe fn attach_security_and_downloads(app: &AppHandle, core: &ICoreWebView2, id: &str, port: u16) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_2, ICoreWebView2_4, COREWEBVIEW2_WEB_RESOURCE_CONTEXT, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
    };
    use webview2_com::{DownloadStartingEventHandler, NavigationStartingEventHandler, SourceChangedEventHandler, WebResourceRequestedEventHandler};
    use windows::core::{w, HSTRING, Interface, PCWSTR, PWSTR};

    let mut token = 0i64;
    let ab = app.state::<NativeBrowser>().adblock.clone();

    // 1. Sub-frame navigation guard: cancel any iframe navigation that fails validate_native_browser_url.
    let frame_nav = NavigationStartingEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut uri = PWSTR::null();
        args.Uri(&mut uri)?;
        let raw = webview2_com::take_pwstr(uri);
        if validate_native_browser_url(&raw, port).is_err() {
            args.SetCancel(true)?;
        }
        Ok(())
    }));
    let _ = core.add_FrameNavigationStarting(&frame_nav, &mut token);

    // 2. Sub-resource isolation: block fetch/XHR/img/script/ws targeting loopback hmd_port ONLY.
    // Narrowing the WebView2 filter to loopback + hmd_port avoids routing external sites (e.g. YouTube comments
    // POST /youtubei/v1/next) through the synchronous UI-thread COM callback.
    let own_server = [
        format!("*://127.*:{port}/*"),
        format!("*://localhost:{port}/*"),
        format!("*://*.localhost:{port}/*"),
        format!("*://0.0.0.0:{port}/*"),
        format!("*://[::*]:{port}/*"),
        format!("*://[0:*]:{port}/*"),
    ];
    add_request_filters(core, &own_server);
    // 2b. GPU-12 ad & tracker blocker: ONLY the capped scoped `https://<host>/*` + `https://*.<host>/*` patterns.
    let scoped = ab.rules.read().map(|r| r.scoped.clone()).unwrap_or_default();
    add_adblock_filters(core, &scoped);
    let res_ab = ab.clone();
    // v2.6.1 (GPU-12): the page's address and the environment are kept here, so a matched request needs no extra COM round
    // trip. Everything runs on the UI thread that owns this webview; SourceChanged fires before the new page's requests.
    let page_source = |core: &ICoreWebView2| {
        let mut src = PWSTR::null();
        core.Source(&mut src).map(|_| webview2_com::take_pwstr(src)).unwrap_or_default()
    };
    let page_url = std::rc::Rc::new(std::cell::RefCell::new(page_source(core)));
    let source_url = page_url.clone();
    let on_source = SourceChangedEventHandler::create(Box::new(move |core, _| {
        if let Some(core) = core {
            *source_url.borrow_mut() = page_source(&core);
        }
        Ok(())
    }));
    let source_live = core.add_SourceChanged(&on_source, &mut token).is_ok();
    let env_of = |core: &ICoreWebView2| core.cast::<ICoreWebView2_2>().and_then(|c| c.Environment()).ok();
    let env = env_of(core);
    let res_req = WebResourceRequestedEventHandler::create(Box::new(move |sender, args| {
        let Some(args) = args else { return Ok(()) };
        let Ok(req) = args.Request() else { return Ok(()) };
        let mut uri = PWSTR::null();
        req.Uri(&mut uri)?;
        let raw = webview2_com::take_pwstr(uri);
        // True only when the answer is really in place. The environment is asked for again only if tab creation got none.
        let respond = |status: i32, reason: PCWSTR, headers: PCWSTR| -> bool {
            let retry = if env.is_none() { sender.as_ref().and_then(env_of) } else { None };
            let Some(env) = env.as_ref().or(retry.as_ref()) else { return false };
            env.CreateWebResourceResponse(None, status, reason, headers).is_ok_and(|resp| args.SetResponse(&resp).is_ok())
        };
        if is_blocked_subresource_url(&raw, port) {
            respond(403, w!("Blocked"), w!("Content-Type: text/plain"));
            return Ok(());
        }
        // In-memory only: an atomic flag, a non-blocking `try_read` and a pure host check (no IPC / HTTP / waits).
        if res_ab.enabled.load(Ordering::Relaxed) {
            let mut ctx = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
            let _ = args.ResourceContext(&mut ctx);
            // Without SourceChanged the kept address goes stale (wrong allowlist answer), so only then is it read again.
            let fresh = if source_live { None } else { sender.as_ref().map(page_source) };
            let block = res_ab
                .rules
                .try_read()
                .map(|r| {
                    let kept = page_url.borrow(); // ends before respond(): a re-entrant SourceChanged must be able to write it
                    adblock_decision(&r, &raw, fresh.as_deref().unwrap_or(&kept), ctx == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT)
                })
                .unwrap_or(false);
            if block && respond(ADBLOCK_BLOCKED_STATUS, w!("No Content"), w!("Cache-Control: no-store")) {
                res_ab.blocked.fetch_add(1, Ordering::Relaxed);
            }
        }
        Ok(())
    }));
    let _ = core.add_WebResourceRequested(&res_req, &mut token);

    // 3. Single native download handler (`ICoreWebView2_4::add_DownloadStarting`).
    if let Ok(core4) = core.cast::<ICoreWebView2_4>() {
        let (dl_app, dl_tab) = (app.clone(), id.to_string());
        let dl_handler = DownloadStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let Ok(op) = args.DownloadOperation() else { return Ok(()) };
            // Suppress Edge's floating download popup so Hivemind's Downloads drawer owns the UX.
            let _ = args.SetHandled(true);

            let mut uri_p = PWSTR::null();
            let dl_url = op.Uri(&mut uri_p).map(|_| webview2_com::take_pwstr(uri_p)).unwrap_or_default();
            let mut path_p = PWSTR::null();
            let mut result_path = args.ResultFilePath(&mut path_p).map(|_| webview2_com::take_pwstr(path_p)).unwrap_or_default();

            let (custom_dir, ask_confirm, dl_id) = {
                let st = dl_app.state::<NativeBrowser>();
                let dir = st.downloads_dir.lock().ok().and_then(|g| g.clone());
                let ask = st.ask_download_confirm.load(Ordering::SeqCst);
                let seq = st.download_seq.fetch_add(1, Ordering::SeqCst) + 1;
                (dir, ask, format!("dl-{seq}"))
            };

            if let Some(dest) = resolve_download_path(custom_dir.as_deref(), &result_path) {
                let dest_str = dest.to_string_lossy().into_owned();
                if args.SetResultFilePath(&HSTRING::from(dest_str.as_str())).is_ok() {
                    result_path = dest_str;
                }
            }

            let name = sanitize_download_filename(&result_path);
            let mut total = 0i64;
            let _ = op.TotalBytesToReceive(&mut total);
            let dangerous = is_dangerous_download(&name);

            if dangerous || ask_confirm {
                if let Ok(deferral) = args.GetDeferral() {
                    ACTIVE_DOWNLOADS.with(|map| {
                        map.borrow_mut().insert(
                            dl_id.clone(),
                            ActiveDownload {
                                op,
                                args: Some(args),
                                deferral: Some(deferral),
                                tab_id: dl_tab.clone(),
                                name: name.clone(),
                                url: dl_url.clone(),
                                path: result_path.clone(),
                            },
                        );
                    });
                    emit(
                        &dl_app,
                        &dl_tab,
                        json!({
                            "kind": "download_confirm",
                            "id": dl_id,
                            "name": name,
                            "url": dl_url,
                            "path": result_path,
                            "totalBytes": total.max(0),
                            "dangerous": dangerous
                        }),
                    );
                    return Ok(());
                }
                // Deferral unavailable: fail closed on dangerous downloads.
                let _ = args.SetCancel(true);
                return Ok(());
            }

            wire_download_operation(
                &dl_app,
                &op,
                DownloadMeta { tab_id: &dl_tab, dl_id: &dl_id, name: &name, url: &dl_url, path: &result_path, total_bytes: total.max(0) },
            );
            ACTIVE_DOWNLOADS.with(|map| {
                map.borrow_mut().insert(
                    dl_id,
                    ActiveDownload { op, args: None, deferral: None, tab_id: dl_tab.clone(), name, url: dl_url, path: result_path },
                );
            });
            Ok(())
        }));
        let _ = core4.add_DownloadStarting(&dl_handler, &mut token);
    }
}

#[cfg(windows)]
struct DownloadMeta<'a> {
    tab_id: &'a str,
    dl_id: &'a str,
    name: &'a str,
    url: &'a str,
    path: &'a str,
    total_bytes: i64,
}

/// v2.4.2 (DAT-07): at most one live download "progress" UI event per this many ms; state changes
/// (done / failed / interrupted) always go out at once through the StateChanged handler.
#[cfg_attr(not(windows), allow(dead_code))]
const DOWNLOAD_PROGRESS_MIN_INTERVAL_MS: u64 = 250;

/// Pure throttle decision for download progress events (unit-tested).
#[cfg_attr(not(windows), allow(dead_code))]
fn download_progress_due(last: Option<Instant>, now: Instant) -> bool {
    last.map_or(true, |t| now.saturating_duration_since(t) >= Duration::from_millis(DOWNLOAD_PROGRESS_MIN_INTERVAL_MS))
}

#[cfg(windows)]
unsafe fn wire_download_operation(app: &AppHandle, op: &ICoreWebView2DownloadOperation, meta: DownloadMeta<'_>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_DOWNLOAD_STATE, COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED, COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED,
        COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS,
    };
    use webview2_com::{BytesReceivedChangedEventHandler, StateChangedEventHandler};

    let (tab_id, dl_id, name, url, path, total_bytes) = (meta.tab_id, meta.dl_id, meta.name, meta.url, meta.path, meta.total_bytes);

    emit(
        app,
        tab_id,
        json!({
            "kind": "download",
            "id": dl_id,
            "state": "started",
            "name": name,
            "url": url,
            "path": path,
            "receivedBytes": 0,
            "totalBytes": total_bytes
        }),
    );

    let mut tok = 0i64;
    let (p_app, p_tab, p_id, p_name, p_url, p_path) = (
        app.clone(),
        tab_id.to_string(),
        dl_id.to_string(),
        name.to_string(),
        url.to_string(),
        path.to_string(),
    );
    let last_progress: std::cell::Cell<Option<Instant>> = std::cell::Cell::new(None);
    let progress = BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
        let Some(op) = op else { return Ok(()) };
        let now = Instant::now();
        if !download_progress_due(last_progress.get(), now) {
            return Ok(()); // throttled: the UI only needs ~4 progress updates a second
        }
        last_progress.set(Some(now));
        let (mut recv, mut tot) = (0i64, 0i64);
        let _ = op.BytesReceived(&mut recv);
        let _ = op.TotalBytesToReceive(&mut tot);
        emit(
            &p_app,
            &p_tab,
            json!({
                "kind": "download",
                "id": p_id,
                "state": "progress",
                "name": p_name,
                "url": p_url,
                "path": p_path,
                "receivedBytes": recv.max(0),
                "totalBytes": tot.max(0)
            }),
        );
        Ok(())
    }));
    let _ = op.add_BytesReceivedChanged(&progress, &mut tok);

    let (s_app, s_tab, s_id, s_name, s_url, s_path) = (
        app.clone(),
        tab_id.to_string(),
        dl_id.to_string(),
        name.to_string(),
        url.to_string(),
        path.to_string(),
    );
    let state_h = StateChangedEventHandler::create(Box::new(move |op, _| {
        let Some(op) = op else { return Ok(()) };
        let mut st = COREWEBVIEW2_DOWNLOAD_STATE::default();
        let _ = op.State(&mut st);
        let (mut recv, mut tot) = (0i64, 0i64);
        let _ = op.BytesReceived(&mut recv);
        let _ = op.TotalBytesToReceive(&mut tot);
        let label = match st {
            COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED => "done",
            COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED => "failed",
            COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS => "progress",
            _ => "progress",
        };
        if matches!(st, COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED | COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED) {
            ACTIVE_DOWNLOADS.with(|map| {
                map.borrow_mut().remove(&s_id);
            });
        }
        emit(
            &s_app,
            &s_tab,
            json!({
                "kind": "download",
                "id": s_id,
                "state": label,
                "name": s_name,
                "url": s_url,
                "path": s_path,
                "receivedBytes": recv.max(0),
                "totalBytes": tot.max(0)
            }),
        );
        Ok(())
    }));
    let _ = op.add_StateChanged(&state_h, &mut tok);
}

#[cfg(windows)]
fn permission_kind_name(kind: webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PERMISSION_KIND) -> &'static str {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ,
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS,
    };
    match kind {
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => "microphone",
        COREWEBVIEW2_PERMISSION_KIND_CAMERA => "camera",
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => "geolocation",
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => "notifications",
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => "clipboard",
        _ => "other",
    }
}

// ==== Page calls — history state, DevTools calls, quick picture and the clean user agent (BRW-06) ====
/// Address + Back / Forward state as a `nav` event.
#[cfg(windows)]
fn nav_event(core: &ICoreWebView2) -> Value {
    use windows::core::{BOOL, PWSTR};
    let (mut back, mut fwd, mut src) = (BOOL::default(), BOOL::default(), PWSTR::null());
    // SAFETY: live out-parameters; take_pwstr frees the string WebView2 allocated.
    let url = unsafe {
        let _ = core.CanGoBack(&mut back);
        let _ = core.CanGoForward(&mut fwd);
        core.Source(&mut src).map(|_| webview2_com::take_pwstr(src)).unwrap_or_default()
    };
    json!({ "kind": "nav", "url": url, "canGoBack": back.as_bool(), "canGoForward": fwd.as_bool() })
}

// Waits for the answer, and the answer arrives on the UI thread. So call it from a worker thread, never from the UI thread.
/// Call a WebView2 DevTools Protocol method synchronously with timeout and return parsed JSON reply.
#[cfg(windows)]
fn call_cdp(view: &Webview, method: &'static str, params_json: String, timeout: Duration) -> Result<Value, String> {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::HSTRING;
    let (tx, rx) = std::sync::mpsc::channel::<Result<Value, String>>();
    with_core(view, move |_, core| {
        let failed = tx.clone();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, reply| {
            let res = hr
                .map_err(|e| e.to_string())
                .and_then(|_| serde_json::from_str::<Value>(&reply).map_err(|e| e.to_string()));
            let _ = tx.send(res);
            Ok(())
        }));
        let m = HSTRING::from(method);
        let p = HSTRING::from(params_json.as_str());
        // SAFETY: COM call on the UI thread that owns this webview.
        if let Err(e) = unsafe { core.CallDevToolsProtocolMethod(&m, &p, &handler) } {
            let _ = failed.send(Err(e.to_string()));
        }
    })?;
    rx.recv_timeout(timeout).map_err(|_| "browser page did not answer in time".to_string())?
}

/// The quick picture that stands in for the page under a menu or dialog (JPEG data URL: smaller and faster than a PNG).
#[cfg(windows)]
fn quick_still(view: &Webview, timeout: Duration) -> Option<String> {
    let val = call_cdp(view, "Page.captureScreenshot", r#"{"format":"jpeg","quality":82,"optimizeForSpeed":true}"#.into(), timeout).ok()?;
    val["data"].as_str().filter(|d| !d.is_empty()).map(|d| format!("data:image/jpeg;base64,{d}"))
}
#[cfg(not(windows))]
fn quick_still(_view: &Webview, _timeout: Duration) -> Option<String> {
    None
}

/// v2.4.1: WebView2's default User-Agent carries an `Edg/<ver>` token (`EdgA/` / `EdgW/` on other builds), so
/// Google and other sites treat Hivemind Browser as "Microsoft Edge" and show browser-download nags ("Choose Chrome,
/// the browser built by Google", "Download Chrome", "Try Opera / Firefox / Edge"). Dropping ONLY that token leaves the
/// standard Chromium UA with the exact real `Chrome/<ver>` / `AppleWebKit` / `Safari` tokens, so sign-in and web apps
/// keep working natively. Whitespace is normalized (never a double space).
pub(crate) fn strip_edge_ua_token(ua: &str) -> String {
    const EDGE_TOKENS: [&str; 4] = ["Edg/", "EdgA/", "EdgW/", "EdgiOS/"];
    ua.split_whitespace()
        .filter(|t| !EDGE_TOKENS.iter().any(|p| t.starts_with(p)))
        .collect::<Vec<_>>()
        .join(" ")
}

/// The cleaned Browser User-Agent. v2.6.1: learned from the main window's own WebView2 at start-up
/// (`seed_clean_user_agent`), so every tab and popup, the first one too, is built with it and never has to load twice.
static CLEAN_BROWSER_UA: std::sync::OnceLock<String> = std::sync::OnceLock::new();

fn clean_browser_ua() -> Option<&'static str> {
    CLEAN_BROWSER_UA.get().map(String::as_str)
}

/// The WebView2 default User-Agent without its Edge token, or None when it does not look like one.
fn clean_ua_from(raw: &str) -> Option<String> {
    Some(strip_edge_ua_token(raw)).filter(|clean| clean.contains("Chrome/"))
}

/// v2.6.1 (BRW-06): learn the clean User-Agent from Hivemind's own window (same runtime, same default) before any Browser
/// tab exists. Read only: that window keeps the User-Agent it has.
pub fn seed_clean_user_agent(main: &tauri::WebviewWindow) {
    #[cfg(windows)]
    let _ = main.with_webview(|wv| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings2;
        use windows::core::{Interface, PWSTR};
        // SAFETY: read-only COM calls on the UI thread that owns this controller; take_pwstr frees the string.
        unsafe {
            let mut raw = PWSTR::null();
            let settings = wv.controller().CoreWebView2().and_then(|core| core.Settings()).and_then(|s| s.cast::<ICoreWebView2Settings2>());
            if settings.and_then(|s| s.UserAgent(&mut raw)).is_ok() {
                if let Some(clean) = clean_ua_from(&webview2_com::take_pwstr(raw)) {
                    let _ = CLEAN_BROWSER_UA.set(clean);
                }
            }
        }
    });
    #[cfg(not(windows))]
    let _ = main;
}

/// Read the WebView2 default User-Agent, strip the Edge token and apply it through `ICoreWebView2Settings2`.
/// Returns true when the UA was changed. Runs on the UI thread that owns `core`.
#[cfg(windows)]
fn apply_clean_user_agent(core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2) -> bool {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings2;
    use windows::core::{Interface, HSTRING, PWSTR};
    // SAFETY: COM calls on the UI thread; take_pwstr frees the string WebView2 allocated.
    unsafe {
        let Ok(settings) = core.Settings() else { return false };
        let Ok(settings2) = settings.cast::<ICoreWebView2Settings2>() else { return false };
        let mut raw = PWSTR::null();
        if settings2.UserAgent(&mut raw).is_err() {
            return false;
        }
        let current = webview2_com::take_pwstr(raw);
        let clean = strip_edge_ua_token(&current);
        if !clean.contains("Chrome/") {
            return false;
        }
        let _ = CLEAN_BROWSER_UA.set(clean.clone());
        clean != current && settings2.SetUserAgent(&HSTRING::from(clean.as_str())).is_ok()
    }
}

// ==== Page events — everything a page reports, marked with its own tab ====
/// Guard a newly created controlled popup window (`browser-popup-<n>`).
#[cfg(windows)]
fn guard_popup_webview(app: &AppHandle, win: &tauri::WebviewWindow, opener_id: &str, port: u16) {
    let app_c = app.clone();
    let id_c = opener_id.to_string();
    let level = app.state::<NativeBrowser>().tracking_level.lock().map(|g| *g).unwrap_or_default();
    let _ = win.with_webview(move |wv| {
        // SAFETY: COM call on the UI thread that owns this popup controller.
        unsafe {
            if let Ok(core) = wv.controller().CoreWebView2() {
                apply_clean_user_agent(&core);
                apply_tracking_level_core(&core, level);
                attach_security_and_downloads(&app_c, &core, &id_c, port);
            }
        }
    });
}
#[cfg(not(windows))]
fn guard_popup_webview(_app: &AppHandle, _win: &tauri::WebviewWindow, _opener_id: &str, _port: u16) {}

/// Page events Tauri has no hook for: in-page navigation, Back / Forward state, addresses that cannot be reached,
/// zoom from the keyboard, full-screen video, sound & mute, site icon, custom context menu, permissions, security
/// guards, single native download handler, and browser keyboard shortcuts.
#[cfg(windows)]
fn watch_page(app: &AppHandle, view: &Webview, id: &str, port: u16, initial_muted: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment9, ICoreWebView2_11, ICoreWebView2_15, ICoreWebView2_2, ICoreWebView2_8,
        COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR,
        COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND, COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE, COREWEBVIEW2_KEY_EVENT_KIND,
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DENY, COREWEBVIEW2_PHYSICAL_KEY_STATUS,
        COREWEBVIEW2_WEB_ERROR_STATUS, COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT,
        COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED, COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET,
        COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED, COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE,
        COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT,
    };
    use webview2_com::{
        AcceleratorKeyPressedEventHandler, ContainsFullScreenElementChangedEventHandler, ContextMenuRequestedEventHandler,
        CustomItemSelectedEventHandler, FaviconChangedEventHandler, HistoryChangedEventHandler,
        IsDocumentPlayingAudioChangedEventHandler, IsMutedChangedEventHandler, NavigationCompletedEventHandler,
        PermissionRequestedEventHandler, SourceChangedEventHandler, WebMessageReceivedEventHandler,
        ZoomFactorChangedEventHandler,
    };
    use windows::core::{w, Interface, BOOL, PWSTR};
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetKeyState, VIRTUAL_KEY, VK_CONTROL, VK_LMENU, VK_LWIN, VK_MENU, VK_RMENU, VK_RWIN, VK_SHIFT};

    let (app, id) = (app.clone(), id.to_string());
    let tracking = app.state::<NativeBrowser>().tracking_level.lock().map(|g| *g).unwrap_or_default();
    let _ = with_core(view, move |controller, core| {
        let mut token = 0i64;
        let send = {
            let (app, id) = (app.clone(), id.clone());
            move |payload: Value| emit(&app, &id, payload)
        };
        let (on_source, on_history, on_done, on_zoom, on_full) = (send.clone(), send.clone(), send.clone(), send.clone(), send.clone());
        let (on_audio, on_muted, on_icon, on_key) = (send.clone(), send.clone(), send.clone(), send);
        // SAFETY: event registration on the UI thread; the handlers live as long as the webview that owns them.
        unsafe {
            // F12 and the page's own menu may open the developer tools (release builds switch them off by default).
            if let Ok(s) = core.Settings() {
                let _ = s.SetAreDevToolsEnabled(true);
            }
            // v2.4.1: no browser-download nags. The tab was already built with the clean UA (seed_clean_user_agent);
            // this only covers a runtime that could not tell it at start-up, from the next request on. Never a reload.
            apply_clean_user_agent(core);
            apply_tracking_level_core(core, tracking);
            attach_security_and_downloads(&app, core, &id, port);

            let source = SourceChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    on_source(nav_event(&core));
                }
                Ok(())
            }));
            let _ = core.add_SourceChanged(&source, &mut token);
            let history = HistoryChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    on_history(nav_event(&core));
                }
                Ok(())
            }));
            let _ = core.add_HistoryChanged(&history, &mut token);
            let (done_app, done_id) = (app.clone(), id.clone());
            let done = NavigationCompletedEventHandler::create(Box::new(move |core, args| {
                let Some(args) = args else { return Ok(()) };
                let mut ok = BOOL::default();
                let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                args.IsSuccess(&mut ok)?;
                args.WebErrorStatus(&mut status)?;
                // Reset per-tab optical lens scale on navigation complete so new pages always start at 1.0x.
                let was_zoomed = done_app
                    .state::<NativeBrowser>()
                    .lens_scales
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(&done_id))
                    .is_some_and(|s| (s - 1.0).abs() > 0.001);
                if was_zoomed {
                    if let Some(c) = core {
                        apply_lens_scale(&c, 1.0);
                    }
                    emit(&done_app, &done_id, json!({ "kind": "lens", "scale": 1.0 }));
                }
                let unreachable = [
                    COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED,
                    COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE,
                    COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT,
                    COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT,
                    COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED,
                    COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET,
                ]
                .contains(&status);
                on_done(json!({ "kind": "done", "ok": ok.as_bool(), "unreachable": !ok.as_bool() && unreachable }));
                Ok(())
            }));
            let _ = core.add_NavigationCompleted(&done, &mut token);
            let zoom = ZoomFactorChangedEventHandler::create(Box::new(move |controller, _| {
                if let Some(c) = controller {
                    let mut z = 1.0f64;
                    c.ZoomFactor(&mut z)?;
                    on_zoom(json!({ "kind": "zoom", "zoom": z }));
                }
                Ok(())
            }));
            let _ = controller.add_ZoomFactorChanged(&zoom, &mut token);
            let (fs_app, fs_id) = (app.clone(), id.clone());
            let full = ContainsFullScreenElementChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(c) = core {
                    let mut on = BOOL::default();
                    c.ContainsFullScreenElement(&mut on)?;
                    let active = on.as_bool();
                    // The UI first (BRW-11): it must know before the window resize below reflows its page.
                    on_full(json!({ "kind": "fullscreen", "on": active }));
                    set_page_fullscreen(&fs_app, &fs_id, active);
                }
                Ok(())
            }));
            let _ = core.add_ContainsFullScreenElementChanged(&full, &mut token);
            let (lens_app, lens_id) = (app.clone(), id.clone());
            let web_msg = WebMessageReceivedEventHandler::create(Box::new(move |core, args| {
                let (Some(core), Some(args)) = (core, args) else { return Ok(()) };
                let mut raw = PWSTR::null();
                if args.TryGetWebMessageAsString(&mut raw).is_err() {
                    return Ok(());
                }
                let msg = webview2_com::take_pwstr(raw);
                // Wave 7/8: strictly validated webpage bar dock-state sync for cross-layer single-tab deduplication
                if let Some(rest) = msg.strip_prefix("hmd_page_dock:") {
                    if rest.len() <= 256 {
                        if let Ok(v) = serde_json::from_str::<Value>(rest) {
                            if let Some(edges) = v.get("edges").and_then(Value::as_object) {
                                let top = edges.get("top").and_then(Value::as_bool).unwrap_or(false);
                                let left = edges.get("left").and_then(Value::as_bool).unwrap_or(false);
                                let right = edges.get("right").and_then(Value::as_bool).unwrap_or(false);
                                let changed = v
                                    .get("changedEdge")
                                    .and_then(Value::as_str)
                                    .filter(|e| matches!(*e, "top" | "left" | "right"));
                                let docked = v.get("docked").and_then(Value::as_bool);
                                emit(
                                    &lens_app,
                                    &lens_id,
                                    json!({
                                        "kind": "page_dock",
                                        "edges": { "top": top, "left": left, "right": right },
                                        "changedEdge": changed,
                                        "docked": docked,
                                    }),
                                );
                            }
                        }
                    }
                    return Ok(());
                }
                // v1.3.16 live Google profile badge sync (top-level Google/YouTube/Gmail only, validated host + avatar URL)
                if msg.starts_with("hmd_google_profile:") {
                    let mut src_p = PWSTR::null();
                    let src_url = core.Source(&mut src_p).map(|_| webview2_com::take_pwstr(src_p)).unwrap_or_default();
                    if let Some(ev) = parse_google_profile_msg(&msg, &src_url) {
                        emit(&lens_app, &lens_id, ev);
                    }
                    return Ok(());
                }
                // v1.3.12 page memory: validated video second / scroll offset reports and fresh-document hellos
                if msg.starts_with("hmd_page_") {
                    if let Some(ev) = parse_page_msg(&msg) {
                        emit(&lens_app, &lens_id, ev);
                    }
                    return Ok(());
                }
                if let Some(combo) = msg.strip_prefix("hmd_pane_middle:") {
                    // Hardware modifier check: webpages can NEVER dock/close panes unless user physically holds Ctrl.
                    if GetKeyState(i32::from(VK_CONTROL.0)) >= 0 {
                        return Ok(());
                    }
                    if matches!(combo, "Ctrl+MiddleClick" | "Ctrl+Shift+MiddleClick") {
                        if let Some(host) = lens_app.get_webview(HOST) {
                            let _ = host.set_focus();
                        }
                        emit(&lens_app, &lens_id, json!({ "kind": "pane_middle", "combo": combo }));
                    }
                    return Ok(());
                }
                if msg.starts_with("hmd_menu_") {
                    let parsed = {
                        let st = lens_app.state::<NativeBrowser>();
                        st.menu_nonce
                            .lock()
                            .ok()
                            .and_then(|mut g| verify_menu_msg(&mut g, &lens_id, &msg))
                    };
                    match parsed {
                        Some(MenuWebMsg::Pick { level, index }) => {
                            if let Some(host) = lens_app.get_webview(HOST) {
                                let _ = host.set_focus();
                            }
                            emit(&lens_app, &lens_id, json!({ "kind": "menu_pick", "level": level, "index": index }));
                        }
                        Some(MenuWebMsg::Hover { level, index }) => {
                            emit(&lens_app, &lens_id, json!({ "kind": "menu_hover", "level": level, "index": index }));
                        }
                        Some(MenuWebMsg::Close) => {
                            emit(&lens_app, &lens_id, json!({ "kind": "menu_close" }));
                        }
                        None => {}
                    }
                    return Ok(());
                }
                // v1.3.31: cross-pane Left Alt relay from active browser tab -> main app (validated by physical GetAsyncKeyState).
                if let Some(flag) = msg.strip_prefix("hmd_alt_left:") {
                    let down = flag == "1" && crate::left_alt_only_held();
                    emit(&lens_app, &lens_id, json!({ "kind": "alt_left", "down": down }));
                    return Ok(());
                }
                // Hardware modifier check: pages can NEVER trigger camera-lens zoom unless user physically holds the bind.
                // GetAsyncKeyState reads live physical key state even when focus is in the main pane or another app.
                let held = |key: VIRTUAL_KEY| GetAsyncKeyState(i32::from(key.0)) < 0;
                if !lens_keys_held(&msg, held(VK_CONTROL), held(VK_SHIFT), held(VK_LMENU), held(VK_RMENU)) {
                    return Ok(());
                }
                if msg == "hmd_lens:in" || msg == "hmd_lens:out" {
                    let _ = core.ExecuteScript(w!("window.__hmdSetLAlt && window.__hmdSetLAlt(1)"), None);
                }
                let next = {
                    let st = lens_app.state::<NativeBrowser>();
                    let Ok(mut map) = st.lens_scales.lock() else { return Ok(()) };
                    let cur = map.get(&lens_id).copied().unwrap_or(1.0);
                    let Some(n) = step_lens_scale(cur, &msg) else { return Ok(()) };
                    map.insert(lens_id.clone(), n);
                    n
                };
                apply_lens_scale(&core, next);
                emit(&lens_app, &lens_id, json!({ "kind": "lens", "scale": next }));
                Ok(())
            }));
            let _ = core.add_WebMessageReceived(&web_msg, &mut token);
            if let Ok(core8) = core.cast::<ICoreWebView2_8>() {
                if initial_muted {
                    let _ = core8.SetIsMuted(true);
                }
                let audio = IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |core, _| {
                    if let Some(core8) = core.and_then(|c| c.cast::<ICoreWebView2_8>().ok()) {
                        let mut on = BOOL::default();
                        core8.IsDocumentPlayingAudio(&mut on)?;
                        on_audio(json!({ "kind": "audio", "playing": on.as_bool() }));
                    }
                    Ok(())
                }));
                let _ = core8.add_IsDocumentPlayingAudioChanged(&audio, &mut token);
                let muted_h = IsMutedChangedEventHandler::create(Box::new(move |core, _| {
                    if let Some(core8) = core.and_then(|c| c.cast::<ICoreWebView2_8>().ok()) {
                        let mut on = BOOL::default();
                        core8.IsMuted(&mut on)?;
                        on_muted(json!({ "kind": "muted", "muted": on.as_bool() }));
                    }
                    Ok(())
                }));
                let _ = core8.add_IsMutedChanged(&muted_h, &mut token);
            }
            // ==== Page events: site permissions and the right-click menu ====
            // Site permissions hook (`add_PermissionRequested`).
            let (perm_app, perm_id) = (app.clone(), id.clone());
            let perm_h = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                let _ = args.PermissionKind(&mut kind);
                let mut uri_p = PWSTR::null();
                let uri = args.Uri(&mut uri_p).map(|_| webview2_com::take_pwstr(uri_p)).unwrap_or_default();
                let kind_name = permission_kind_name(kind);
                if let Some(origin) = origin_of(&uri) {
                    let decision = perm_app
                        .state::<NativeBrowser>()
                        .site_permissions
                        .lock()
                        .ok()
                        .and_then(|m| m.get(&origin).and_then(|k| k.get(kind_name)).cloned());
                    match decision.as_deref() {
                        Some("allow") => {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW);
                        }
                        Some("deny") => {
                            let _ = args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY);
                        }
                        _ => {
                            emit(&perm_app, &perm_id, json!({ "kind": "permission_request", "origin": origin, "permission": kind_name }));
                        }
                    }
                }
                Ok(())
            }));
            let _ = core.add_PermissionRequested(&perm_h, &mut token);

            // Custom page context menu (`ICoreWebView2_11::add_ContextMenuRequested`).
            if let Ok(core11) = core.cast::<ICoreWebView2_11>() {
                let (ctx_app, ctx_id) = (app.clone(), id.clone());
                let ctx_h = ContextMenuRequestedEventHandler::create(Box::new(move |core, args| {
                    let (Some(core), Some(args)) = (core, args) else { return Ok(()) };
                    let Ok(items) = args.MenuItems() else { return Ok(()) };
                    let Ok(target) = args.ContextMenuTarget() else { return Ok(()) };
                    let Ok(core2) = core.cast::<ICoreWebView2_2>() else { return Ok(()) };
                    let Ok(env) = core2.Environment() else { return Ok(()) };
                    let Ok(env9) = env.cast::<ICoreWebView2Environment9>() else { return Ok(()) };

                    let mut count = 0u32;
                    let _ = items.Count(&mut count);
                    let mut insert_at = count;
                    let mut added_sep = false;
                    let mut add_sep = |items: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2ContextMenuItemCollection, at: &mut u32| {
                        if !added_sep {
                            if let Ok(sep) = env9.CreateContextMenuItem(w!(""), None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_SEPARATOR) {
                                if items.InsertValueAtIndex(*at, &sep).is_ok() {
                                    *at += 1;
                                    added_sep = true;
                                }
                            }
                        }
                    };

                    let mut has_link = BOOL::default();
                    let _ = target.HasLinkUri(&mut has_link);
                    if has_link.as_bool() {
                        let mut lp = PWSTR::null();
                        let link = target.LinkUri(&mut lp).map(|_| webview2_com::take_pwstr(lp)).unwrap_or_default();
                        if validate_native_browser_url(&link, port).is_ok() {
                            add_sep(&items, &mut insert_at);
                            if let Ok(mi) = env9.CreateContextMenuItem(w!("Open link in new tab"), None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND) {
                                let (a, tid, u) = (ctx_app.clone(), ctx_id.clone(), link.clone());
                                let mut t2 = 0i64;
                                let sel = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                                    emit(&a, &tid, json!({ "kind": "new_tab", "url": u, "fromTabId": tid }));
                                    Ok(())
                                }));
                                let _ = mi.add_CustomItemSelected(&sel, &mut t2);
                                if items.InsertValueAtIndex(insert_at, &mi).is_ok() {
                                    insert_at += 1;
                                }
                            }
                            if let Ok(mi) = env9.CreateContextMenuItem(w!("Copy link address"), None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND) {
                                let (a, tid, u) = (ctx_app.clone(), ctx_id.clone(), link);
                                let mut t2 = 0i64;
                                let sel = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                                    emit(&a, &tid, json!({ "kind": "copy_text", "text": u }));
                                    Ok(())
                                }));
                                let _ = mi.add_CustomItemSelected(&sel, &mut t2);
                                if items.InsertValueAtIndex(insert_at, &mi).is_ok() {
                                    insert_at += 1;
                                }
                            }
                        }
                    }

                    let mut tkind = COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND::default();
                    let _ = target.Kind(&mut tkind);
                    let mut has_src = BOOL::default();
                    let _ = target.HasSourceUri(&mut has_src);
                    if tkind == COREWEBVIEW2_CONTEXT_MENU_TARGET_KIND_IMAGE && has_src.as_bool() {
                        let mut sp = PWSTR::null();
                        let src = target.SourceUri(&mut sp).map(|_| webview2_com::take_pwstr(sp)).unwrap_or_default();
                        if validate_native_browser_url(&src, port).is_ok() {
                            add_sep(&items, &mut insert_at);
                            for (label, act) in [(w!("Send image to Chat"), "chat"), (w!("Annotate image"), "annotate")] {
                                if let Ok(mi) = env9.CreateContextMenuItem(label, None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND) {
                                    let (a, tid, u) = (ctx_app.clone(), ctx_id.clone(), src.clone());
                                    let mut t2 = 0i64;
                                    let sel = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                                        emit(&a, &tid, json!({ "kind": "context_image", "action": act, "url": u }));
                                        Ok(())
                                    }));
                                    let _ = mi.add_CustomItemSelected(&sel, &mut t2);
                                    if items.InsertValueAtIndex(insert_at, &mi).is_ok() {
                                        insert_at += 1;
                                    }
                                }
                            }
                        }
                    }

                    add_sep(&items, &mut insert_at);
                    if let Ok(mi) = env9.CreateContextMenuItem(w!("Inspect"), None, COREWEBVIEW2_CONTEXT_MENU_ITEM_KIND_COMMAND) {
                        let c_dev = core.clone();
                        let mut t2 = 0i64;
                        let sel = CustomItemSelectedEventHandler::create(Box::new(move |_, _| {
                            let _ = c_dev.OpenDevToolsWindow();
                            Ok(())
                        }));
                        let _ = mi.add_CustomItemSelected(&sel, &mut t2);
                        let _ = items.InsertValueAtIndex(insert_at, &mi);
                    }
                    Ok(())
                }));
                let _ = core11.add_ContextMenuRequested(&ctx_h, &mut token);
            }

            if let Ok(core15) = core.cast::<ICoreWebView2_15>() {
                let icon = FaviconChangedEventHandler::create(Box::new(move |core, _| {
                    if let Some(core15) = core.and_then(|c| c.cast::<ICoreWebView2_15>().ok()) {
                        let mut uri = PWSTR::null();
                        core15.FaviconUri(&mut uri)?;
                        if let Some(url) = favicon_url(&webview2_com::take_pwstr(uri), port) {
                            on_icon(json!({ "kind": "favicon", "url": url }));
                        }
                    }
                    Ok(())
                }));
                let _ = core15.add_FaviconChanged(&icon, &mut token);
            }
            let keys = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                    return Ok(());
                }
                let mut vk = 0u32;
                args.VirtualKey(&mut vk)?;
                let down = |key: VIRTUAL_KEY| GetKeyState(i32::from(key.0)) < 0;
                if down(VK_LWIN) || down(VK_RWIN) {
                    return Ok(());
                }
                let Some((action, combo)) = chrome_shortcut(vk, down(VK_CONTROL), down(VK_SHIFT), down(VK_MENU)) else { return Ok(()) };
                args.SetHandled(true)?;
                let mut key = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                args.PhysicalKeyStatus(&mut key)?;
                if !key.WasKeyDown.as_bool() {
                    // holding Ctrl+W down closes one tab, not all of them
                    on_key(json!({ "kind": "shortcut", "action": action, "combo": combo }));
                }
                Ok(())
            }));
            let _ = controller.add_AcceleratorKeyPressed(&keys, &mut token);
        }
    });
}
#[cfg(not(windows))]
fn watch_page(_app: &AppHandle, _view: &Webview, _id: &str, _port: u16, _initial_muted: bool) {}

// ==== Building a page — one at a time, in the normal or the private session (BRW-02) ====
/// Build one tab's page (never called on the UI thread: creating a webview there would deadlock).
fn create(app: &AppHandle, id: &str, url: Url, port: u16, p: Place) -> Result<Webview, String> {
    let window = app.get_window(HOST).ok_or_else(|| "the main window is gone".to_string())?;
    let profile = data_dir().ok_or_else(|| "no data folder".to_string())?.join(PROFILE_DIR);
    std::fs::create_dir_all(&profile).map_err(|e| format!("browser profile folder: {e}"))?;
    let opts = app.state::<NativeBrowser>().pending_opts.lock().map(|g| *g).unwrap_or_default();
    let dock_on = app.state::<NativeBrowser>().page_bar_docking.load(Ordering::SeqCst);
    let init_js = if dock_on {
        BROWSER_UX_INIT_JS.to_string()
    } else {
        format!("window.__hmdPageDockEnabled=false;\n{BROWSER_UX_INIT_JS}")
    };
    let (popup_app, popup_id) = (app.clone(), id.to_string());
    let (load_id, title_id) = (id.to_string(), id.to_string());
    let is_private = opts.private;
    if let Ok(mut private) = app.state::<NativeBrowser>().private_tabs.lock() {
        if is_private {
            private.insert(id.to_string());
        } else {
            private.remove(id);
        }
    }
    let mut builder = WebviewBuilder::new(tab_label(id)?, WebviewUrl::External(url))
        .data_directory(profile)
        .additional_browser_args(crate::webview_args())
        .incognito(is_private)
        .initialization_script(&init_js)
        .zoom_hotkeys_enabled(true)
        .focused(false) // a page an AI model opened never takes the keyboard from the chat box
        .disable_drag_drop_handler() // the page gets normal web drag and drop (file uploads)
        .on_navigation(move |u| validate_native_browser_url(u.as_str(), port).is_ok())
        .on_new_window(move |u, features| match popup_policy(
            u.as_str(),
            features.size().is_some() || features.position().is_some(),
            port,
            popup_app.state::<NativeBrowser>().popup_mode.lock().map(|g| *g).unwrap_or_default(),
        ) {
                _ if is_agent_opener(&popup_id) => NewWindowResponse::Deny, // v2.5.3 (BRW-09)
                Popup::Window => {
                    let seq = popup_app.state::<NativeBrowser>().popup_seq.fetch_add(1, Ordering::SeqCst) + 1;
                    let label = format!("{POPUP_PREFIX}{seq}");
                    let blank: Url = "about:blank".parse().expect("about:blank parses");
                    let title = if u.as_str() == "about:blank" { "Sign in - Hivemind Browser" } else { u.as_str() };
                    let mut p_builder = WebviewWindowBuilder::new(&popup_app, &label, WebviewUrl::External(blank))
                        .additional_browser_args(crate::webview_args())
                        .window_features(features)
                        .incognito(is_private)
                        .title(title)
                        .on_navigation(move |nav_u| validate_native_browser_url(nav_u.as_str(), port).is_ok())
                        .on_document_title_changed(|win, t| {
                            let _ = win.set_title(&t);
                        });
                    if let Some(ua) = clean_browser_ua() {
                        p_builder = p_builder.user_agent(ua);
                    }
                    match p_builder.build() {
                        Ok(pop_win) => {
                            if let Ok(mut list) = popup_app.state::<NativeBrowser>().popup_labels.lock() {
                                list.push(label.clone());
                            }
                            let rm_app = popup_app.clone();
                            let rm_label = label;
                            pop_win.on_window_event(move |ev| {
                                if matches!(ev, tauri::WindowEvent::Destroyed) {
                                    if let Ok(mut list) = rm_app.state::<NativeBrowser>().popup_labels.lock() {
                                        list.retain(|x| x != &rm_label);
                                    }
                                }
                            });
                            guard_popup_webview(&popup_app, &pop_win, &popup_id, port);
                            NewWindowResponse::Create { window: pop_win }
                        }
                        Err(_) => NewWindowResponse::Deny,
                    }
                }
                Popup::Deny => NewWindowResponse::Deny,
                Popup::NewTab(u) => {
                    emit(&popup_app, &popup_id, json!({ "kind": "new_tab", "url": u.as_str(), "fromTabId": popup_id }));
                    NewWindowResponse::Deny
                }
            })
        .on_page_load(move |view, p| {
            let loading = p.event() == PageLoadEvent::Started;
            // GPU-12: Started re-pushes the CDP overflow list for the new site; Finished (re)applies the cosmetic style.
            let ab = view.app_handle().state::<NativeBrowser>().adblock.clone();
            apply_adblock_to_page(&view, &ab, p.url().as_str(), !loading, loading);
            if loading {
                if let Ok(mut scales) = view.app_handle().state::<NativeBrowser>().lens_scales.lock() {
                    scales.remove(&load_id);
                }
                if let Ok(mut nonce) = view.app_handle().state::<NativeBrowser>().menu_nonce.lock() {
                    if nonce.as_ref().is_some_and(|(t, _)| t == &load_id) {
                        *nonce = None;
                    }
                }
                emit(view.app_handle(), &load_id, json!({ "kind": "audio", "playing": false }));
            }
            emit(view.app_handle(), &load_id, json!({ "kind": "load", "url": p.url().as_str(), "loading": loading }));
        })
        .on_document_title_changed(move |view, title| emit(view.app_handle(), &title_id, json!({ "kind": "title", "title": title })));
    if let Some(ua) = clean_browser_ua() {
        builder = builder.user_agent(ua); // v2.4.1: Edge token already stripped (strip_edge_ua_token)
    }
    let view = window
        .add_child(builder, LogicalPosition::new(p.x, p.y), LogicalSize::new(p.w, p.h))
        .map_err(|e| format!("could not start the built-in browser: {e}"))?;
    if !app.state::<NativeBrowser>().wanted.load(Ordering::SeqCst) {
        let _ = view.hide();
    }
    watch_page(app, &view, id, port, opts.muted);
    note_audio_owner(&view);
    raise_resize_borders(&window);
    Ok(view)
}

/// Tell the Volume Mixer brander which WebView2 browser process runs the Browser environment, so this tab's audio
/// shows as "Hivemind Browser" on its own slider instead of mixing with the main app's "Hivemind Desktop" audio.
#[cfg(windows)]
fn note_audio_owner(view: &Webview) {
    let _ = with_core(view, |_, core| {
        let mut pid = 0u32;
        // SAFETY: COM getter on the UI thread that owns this webview.
        if unsafe { core.BrowserProcessId(&mut pid) }.is_ok() {
            crate::audio_branding::note_browser_process(pid);
        }
    });
}
#[cfg(not(windows))]
fn note_audio_owner(_view: &Webview) {}

// ==== Window upkeep — resize borders, lens zoom, request filters and monitor fullscreen (GPU-06, BRW-11) ====

/// A frameless window is resized through a thin strip window Tauri puts above its webview. A webview added later lands
/// on top of that strip, so the strip goes back to the top here (otherwise the edge next to the page cannot be dragged).
/// Also enforces `WS_CLIPSIBLINGS | WS_CLIPCHILDREN` on every `WRY_WEBVIEW` child so sibling webviews never overlap unclipped.
#[cfg(windows)]
fn raise_resize_borders(window: &tauri::Window) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::{
            FindWindowExW, GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, HWND_TOP, SWP_NOACTIVATE,
            SWP_NOMOVE, SWP_NOSIZE, WS_CLIPCHILDREN, WS_CLIPSIBLINGS,
        };
        let Ok(hwnd) = win.hwnd() else { return };
        // SAFETY: plain child lookup, style update, and z-order change inside our own window, on its own thread.
        unsafe {
            let want = (WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0) as isize;
            let mut cur = None;
            while let Ok(child) = FindWindowExW(Some(hwnd), cur, w!("WRY_WEBVIEW"), None) {
                if child.0.is_null() {
                    break;
                }
                let st = GetWindowLongPtrW(child, GWL_STYLE);
                if (st & want) != want {
                    SetWindowLongPtrW(child, GWL_STYLE, st | want);
                }
                cur = Some(child);
            }
            if let Ok(strip) = FindWindowExW(Some(hwnd), None, w!("TAURI_DRAG_RESIZE_BORDERS"), None) {
                let _ = SetWindowPos(strip, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
        }
    });
}
#[cfg(not(windows))]
fn raise_resize_borders(_window: &tauri::Window) {}

#[cfg(windows)]
fn apply_lens_scale(core: &ICoreWebView2, scale: f64) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::{w, HSTRING};
    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
    let args = HSTRING::from(format!("{{\"pageScaleFactor\":{:.2}}}", clean_lens_scale(scale)));
    // SAFETY: COM call on the UI thread that owns this core webview.
    unsafe {
        let _ = core.CallDevToolsProtocolMethod(w!("Emulation.setPageScaleFactor"), &args, &handler);
    }
}

/// v2.5.1: register WebResourceRequested patterns for document requests INCLUDING cross-origin iframes
/// (`ICoreWebView2_22`, source kind DOCUMENT). A runtime without it (or one that refuses a pattern) gets the legacy
/// filter, which cannot see inside cross-origin iframes; that weaker coverage is logged once per run.
#[cfg(windows)]
fn add_request_filters(core: &ICoreWebView2, patterns: &[String]) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_DOCUMENT,
    };
    use windows::core::{Interface, HSTRING};
    static DEGRADED_LOGGED: AtomicBool = AtomicBool::new(false);
    let core22 = core.cast::<ICoreWebView2_22>().ok();
    for pat in patterns {
        // SAFETY: COM calls on the UI thread that owns this core webview.
        let full = core22.as_ref().is_some_and(|c| unsafe {
            c.AddWebResourceRequestedFilterWithRequestSourceKinds(
                &HSTRING::from(pat.as_str()),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_DOCUMENT,
            )
            .is_ok()
        });
        if full {
            continue;
        }
        // SAFETY: as above.
        let _ = unsafe { core.AddWebResourceRequestedFilter(&HSTRING::from(pat.as_str()), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL) };
        if !DEGRADED_LOGGED.swap(true, Ordering::Relaxed) {
            eprintln!("Hivemind Browser: this WebView2 runtime has no ICoreWebView2_22 request filters; loopback and ad-block filters do not cover cross-origin iframes");
        }
    }
}

/// GPU-12: register the capped scoped ad-block patterns (built by `scoped_adblock_patterns`, never `*`).
#[cfg(windows)]
fn add_adblock_filters(core: &ICoreWebView2, patterns: &[String]) {
    let capped: Vec<String> = patterns.iter().take(ADBLOCK_MAX_SCOPED_PATTERNS).cloned().collect();
    add_request_filters(core, &capped);
}

/// Drop scoped ad-block patterns that are no longer in force (through the same interface they were added with).
#[cfg(windows)]
fn remove_adblock_filters(core: &ICoreWebView2, patterns: &[String]) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_DOCUMENT,
    };
    use windows::core::{Interface, HSTRING};
    let core22 = core.cast::<ICoreWebView2_22>().ok();
    for pat in patterns {
        // SAFETY: COM calls on the UI thread that owns this core webview.
        let done = core22.as_ref().is_some_and(|c| unsafe {
            c.RemoveWebResourceRequestedFilterWithRequestSourceKinds(
                &HSTRING::from(pat.as_str()),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_DOCUMENT,
            )
            .is_ok()
        });
        if !done {
            // SAFETY: as above.
            let _ = unsafe { core.RemoveWebResourceRequestedFilter(&HSTRING::from(pat.as_str()), COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL) };
        }
    }
}

/// Fire-and-forget CDP `Network.setBlockedURLs` for the large-list overflow (an empty list clears it).
#[cfg(windows)]
fn push_blocked_urls(core: &ICoreWebView2, urls: &[String]) {
    use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
    use windows::core::{w, HSTRING};
    let params = HSTRING::from(json!({ "urls": urls }).to_string());
    // SAFETY: COM calls on the UI thread that owns this core webview; replies are ignored (never waited on).
    unsafe {
        if !urls.is_empty() {
            let enable = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
            let _ = core.CallDevToolsProtocolMethod(w!("Network.enable"), w!("{}"), &enable);
        }
        let done = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
        let _ = core.CallDevToolsProtocolMethod(w!("Network.setBlockedURLs"), &params, &done);
    }
}

/// Logical size of the whole host window (for monitor fullscreen video).
fn full_window_place(window: &tauri::Window) -> Option<Place> {
    let size = window.inner_size().ok()?;
    let scale = window.scale_factor().unwrap_or(1.0).max(0.25);
    Some(clean_bounds(0.0, 0.0, f64::from(size.width) / scale, f64::from(size.height) / scale))
}

const EXIT_FULLSCREEN_JS: &str = "try { if (document.fullscreenElement) document.exitFullscreen(); } catch {}";

/// Real monitor fullscreen for HTML5 video inside a browser tab (stores `pre_fs_bounds` separately so `last_bounds`
/// is NEVER overwritten with the fullscreen monitor rect).
fn set_page_fullscreen(app: &AppHandle, tab_id: &str, on: bool) {
    let Some(st) = app.try_state::<NativeBrowser>() else { return };
    let Some(window) = app.get_window(HOST) else { return };
    if on {
        if !may_fill_monitor(active_tab(app).as_deref(), tab_id) {
            if let Some(view) = tab_view(app, tab_id) {
                let _ = view.eval(EXIT_FULLSCREEN_JS);
            }
            return;
        }
        let prev = st.fullscreen_tab.lock().ok().and_then(|mut g| g.replace(tab_id.to_string()));
        if prev.is_none() {
            // Snapshot pre-fullscreen docked bounds once before entering monitor fullscreen.
            if let Ok(mut pre) = st.pre_fs_bounds.lock() {
                *pre = st.last_bounds.lock().ok().and_then(|g| *g);
            }
            let max = window.is_maximized().unwrap_or(false);
            st.was_maximized.store(max, Ordering::SeqCst);
            let _ = window.set_fullscreen(true);
        }
        if let (Some(view), Some(full)) = (tab_view(app, tab_id), full_window_place(&window)) {
            let _ = place_rect(app, &view, full, false);
        }
        return;
    }
    let cleared = st
        .fullscreen_tab
        .lock()
        .ok()
        .map(|mut g| {
            if g.as_deref() == Some(tab_id) {
                *g = None;
                true
            } else {
                false
            }
        })
        .unwrap_or(false);
    if !cleared {
        return;
    }
    let _ = window.set_fullscreen(false);
    if st.was_maximized.swap(false, Ordering::SeqCst) {
        let _ = window.maximize();
    }
    raise_resize_borders(&window);
    let saved = st
        .pre_fs_bounds
        .lock()
        .ok()
        .and_then(|mut g| g.take())
        .or_else(|| st.last_bounds.lock().ok().and_then(|g| *g));
    if let (Some(view), Some(saved)) = (tab_view(app, tab_id), saved) {
        let _ = place(app, &view, saved);
    }
}

/// Exit HTML5 fullscreen on `tab_id` if it is currently fullscreened (prevents stuck fullscreen on tab switch/close/modal).
fn exit_fullscreen_if_tab(app: &AppHandle, tab_id: &str) {
    let is_fs = app
        .try_state::<NativeBrowser>()
        .and_then(|st| st.fullscreen_tab.lock().ok().map(|g| g.as_deref() == Some(tab_id)))
        .unwrap_or(false);
    if !is_fs {
        return;
    }
    if let Some(view) = tab_view(app, tab_id) {
        let _ = view.eval(EXIT_FULLSCREEN_JS);
    }
    set_page_fullscreen(app, tab_id, false);
}

// ==== Window events, and closing every page ====
/// Keep a fullscreen browser tab locked 1:1 to the monitor when `main` enters/changes fullscreen size.
pub fn notify_resized(window: &tauri::Window) {
    if window.label() != HOST {
        return;
    }
    let app = window.app_handle();
    let fs_id = app.try_state::<NativeBrowser>().and_then(|st| st.fullscreen_tab.lock().ok().and_then(|g| g.clone()));
    if let (Some(id), Some(full)) = (fs_id, full_window_place(window)) {
        if let Some(view) = tab_view(app, &id) {
            let _ = place_rect(app, &view, full, false);
        }
    }
}

/// Monitor DPI changed: re-apply the active tab's bounds at the new scale factor and tell the UI to re-measure.
pub fn notify_scale_changed(window: &tauri::Window) {
    if window.label() != HOST {
        return;
    }
    let app = window.app_handle();
    let scale = window.scale_factor().unwrap_or(1.0);
    if let Some(st) = app.try_state::<NativeBrowser>() {
        let fs_id = st.fullscreen_tab.lock().ok().and_then(|g| g.clone());
        if let (Some(id), Some(full)) = (fs_id, full_window_place(window)) {
            if let Some(view) = tab_view(app, &id) {
                let _ = place_rect(app, &view, full, false);
            }
        } else if let (Some(id), Some(saved)) = (active_tab(app), st.last_bounds.lock().ok().and_then(|g| *g)) {
            if let Some(view) = tab_view(app, &id) {
                let _ = place_rect(app, &view, saved, false);
            }
        }
    }
    if let Some(id) = active_tab(app) {
        emit(app, &id, json!({ "kind": "dpi", "scale": scale }));
    }
}

/// The window moved: tell its webviews, so drop-down lists and autofill open in the right place. (Tauri only does this
/// itself in builds without multi-webview support.)
#[cfg(windows)]
pub fn notify_moved(window: &tauri::Window) {
    for view in window.webviews() {
        let _ = view.with_webview(|wv| {
            // SAFETY: COM call on the UI thread that owns this controller.
            let _ = unsafe { wv.controller().NotifyParentWindowPositionChanged() };
        });
    }
}
#[cfg(not(windows))]
pub fn notify_moved(_window: &tauri::Window) {}

/// Close every tab's page and every tracked popup window (also on app exit).
pub fn close_page(app: &AppHandle) {
    if let Some(fs_id) = app.try_state::<NativeBrowser>().and_then(|st| st.fullscreen_tab.lock().ok().and_then(|g| g.clone())) {
        set_page_fullscreen(app, &fs_id, false);
    }
    let popups: Vec<String> = app
        .try_state::<NativeBrowser>()
        .and_then(|st| st.popup_labels.lock().ok().map(|mut g| std::mem::take(&mut *g)))
        .unwrap_or_default();
    for label in popups {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
    }
    for (label, win) in app.webview_windows() {
        if label.starts_with(POPUP_PREFIX) {
            let _ = win.close();
        }
    }
    if let Some(st) = app.try_state::<NativeBrowser>() {
        st.wanted.store(false, Ordering::SeqCst);
        if let Ok(mut tabs) = st.open_tabs.lock() {
            tabs.clear();
        }
        if let Ok(mut scales) = st.lens_scales.lock() {
            scales.clear();
        }
        if let Ok(mut private) = st.private_tabs.lock() {
            private.clear();
        }
        if let Ok(mut pre) = st.pre_fs_bounds.lock() {
            *pre = None;
        }
        set_active(app, None);
    }
    for (label, view) in app.webviews() {
        if label.starts_with(TAB_PREFIX) {
            let _ = view.close();
        }
    }
}

// ==== Commands — open, switch, close, place and drive a tab ====

/// v1.3.31: relay main-pane Left Alt state into the active browser tab so cross-pane wheel zoom prevents scroll on tick 1.
pub(crate) fn sync_left_alt(app: &AppHandle, down: bool) {
    let effective = down && crate::left_alt_only_held();
    if let Some(id) = active_tab(app) {
        if let Some(wv) = tab_view(app, &id) {
            let js = if effective {
                "try { window.__hmdSetLAlt && window.__hmdSetLAlt(1); } catch {}"
            } else {
                "try { window.__hmdSetLAlt && window.__hmdSetLAlt(0); } catch {}"
            };
            let _ = wv.eval(js);
        }
    }
}

/// Open an address in a tab and bring that tab to the front, creating its page on first use.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_native_open(
    webview: Webview,
    tab_id: Option<String>,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    muted: Option<bool>,
    private: Option<bool>,
    visible: Option<bool>,
) -> Result<(), String> {
    only_host(&webview)?;
    // WKWebView/WebKitGTK tabs would open without watch_page / attach_security_and_downloads
    // (no loopback-port isolation, sub-frame guard, permission policy or download gate).
    if !cfg!(windows) {
        return Err("Built-in browser preview is disabled on macOS/Linux until WKWebView/WebKitGTK security hooks are implemented.".into());
    }
    let app = webview.app_handle().clone();
    let id = validate_tab_id(tab_id.as_deref())?;
    let port = own_port(&app)?;
    let url = validate_native_browser_url(&url, port)?;
    let at = clean_bounds(x, y, width, height);
    let initial_muted = muted.unwrap_or(false);
    let is_private = private.unwrap_or(false);
    let show_now = visible.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || {
        // never while the splash / jigsaw still covers a cloaked main window
        let t = Instant::now();
        while !app.state::<Shell>().revealed.load(Ordering::SeqCst) {
            if t.elapsed() > REVEAL_WAIT {
                return Err("the window is still starting".to_string());
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let st = app.state::<NativeBrowser>();
        let _one = st.opening.lock().map_err(|_| "the built-in browser is not available".to_string())?;
        {
            let mut tabs = st.open_tabs.lock().map_err(|_| "the built-in browser is not available".to_string())?;
            reserve(&mut tabs, &id)?;
        }
        let before = set_active(&app, Some(&id)).filter(|b| *b != id);
        if let Some(ref b) = before {
            exit_fullscreen_if_tab(&app, b);
        }
        hide_tab(&app, before);
        note_bounds(&app, at);
        st.wanted.store(show_now, Ordering::SeqCst);
        if let Ok(mut opts) = st.pending_opts.lock() {
            *opts = PendingCreateOpts { muted: initial_muted, private: is_private };
        }
        let view = match tab_view(&app, &id) {
            Some(view) => {
                view.navigate(url).map_err(|e| e.to_string())?;
                view
            }
            None => create(&app, &id, url, port, at).inspect_err(|_| forget(&app, &id))?,
        };
        // the user may have closed or left this tab, or moved the panel, while its page was being built
        if !is_open(&app, &id) {
            let _ = view.close();
            return Err("the tab was closed".to_string());
        }
        if active_tab(&app).as_deref() != Some(id.as_str()) {
            return view.hide().map_err(|e| e.to_string());
        }
        let latest = st.last_bounds.lock().ok().and_then(|g| *g).unwrap_or(at);
        place(&app, &view, latest)
    })
    .await
    .map_err(|e| format!("built-in browser: {e}"))?
}

/// Bring a tab to the front. False = it has no page yet (a restored tab): nothing shows until the UI opens its address.
#[tauri::command]
pub fn browser_native_switch(webview: Webview, tab_id: String, x: f64, y: f64, width: f64, height: f64) -> Result<bool, String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    let id = validate_tab_id(Some(&tab_id))?;
    let before = set_active(app, Some(&id)).filter(|b| *b != id);
    if let Some(ref b) = before {
        exit_fullscreen_if_tab(app, b);
    }
    hide_tab(app, before);
    let at = clean_bounds(x, y, width, height);
    note_bounds(app, at);
    match tab_view(app, &id) {
        Some(view) => {
            // Wake suspended tab if it was sleeping via TrySuspend.
            #[cfg(windows)]
            {
                let (wake_app, wake_id) = (app.clone(), id.clone());
                let _ = with_core(&view, move |_, core| {
                    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
                    use windows::core::{Interface, BOOL};
                    if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                        let mut suspended = BOOL::default();
                        // SAFETY: COM calls on the UI thread that owns this webview.
                        unsafe {
                            if core3.IsSuspended(&mut suspended).is_ok() && suspended.as_bool() {
                                let _ = core3.Resume();
                                emit(&wake_app, &wake_id, json!({ "kind": "sleeping", "sleeping": false }));
                            }
                        }
                    }
                });
            }
            place(app, &view, at).map(|()| true)
        }
        None => {
            app.state::<NativeBrowser>().wanted.store(false, Ordering::SeqCst);
            Ok(false)
        }
    }
}

/// Close one tab's page for good.
#[tauri::command]
pub fn browser_native_close_tab(webview: Webview, tab_id: String) -> Result<(), String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    let id = validate_tab_id(Some(&tab_id))?;
    exit_fullscreen_if_tab(app, &id);
    if let Ok(mut scales) = app.state::<NativeBrowser>().lens_scales.lock() {
        scales.remove(&id);
    }
    forget(app, &id);
    if active_tab(app).as_deref() == Some(id.as_str()) {
        set_active(app, None);
        app.state::<NativeBrowser>().wanted.store(false, Ordering::SeqCst);
    }
    match tab_view(app, &id) {
        Some(view) => view.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn browser_native_bounds(webview: Webview, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    let at = clean_bounds(x, y, width, height);
    let in_fs = app.state::<NativeBrowser>().fullscreen_tab.lock().ok().is_some_and(|g| g.is_some());
    if in_fs {
        return Ok(());
    }
    note_bounds(app, at);
    place(app, &page(app, None)?, at)
}

/// Show / hide without touching the page: video position, forms and sign-ins stay as they are.
/// With `exit_fullscreen` (a dialog opened, the panel left the screen) a hide ends monitor fullscreen cleanly, so HMD
/// modals are never covered or stuck. Any other hide waits until the video leaves fullscreen by itself (BRW-11).
#[tauri::command]
pub fn browser_native_visible(webview: Webview, visible: bool, exit_fullscreen: Option<bool>) -> Result<(), String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    if hide_ends_fullscreen(visible, exit_fullscreen) {
        if let Some(fs_id) = app.state::<NativeBrowser>().fullscreen_tab.lock().ok().and_then(|g| g.clone()) {
            exit_fullscreen_if_tab(app, &fs_id);
        }
    }
    app.state::<NativeBrowser>().wanted.store(visible, Ordering::SeqCst);
    apply_visible(app, &page(app, None)?)
}

/// Drive one tab's page (the active one when no tab is named).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn browser_native_nav(
    webview: Webview,
    tab_id: Option<String>,
    action: String,
    url: Option<String>,
    zoom: Option<f64>,
    muted: Option<bool>,
    query: Option<String>,
    back: Option<bool>,
    enabled: Option<bool>,
) -> Result<(), String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    if action == "focus_host" {
        return webview.set_focus().map_err(|e| e.to_string()); // the keyboard goes back to Hivemind (its address bar)
    }
    let resolved_id = match tab_id.as_deref() {
        Some(id) => validate_tab_id(Some(id))?,
        None => active_tab(app).unwrap_or_else(|| DEFAULT_TAB.to_string()),
    };
    let view = page(app, tab_id.as_deref())?;
    match action.as_str() {
        "go" => {
            let u = validate_native_browser_url(url.as_deref().unwrap_or(""), own_port(app)?)?;
            view.navigate(u).map_err(|e| e.to_string())
        }
        #[cfg(windows)]
        "back" => with_core(&view, |_, core| {
            // SAFETY: native COM navigation on the UI thread that owns this webview.
            let _ = unsafe { core.GoBack() };
        }),
        #[cfg(not(windows))]
        "back" => view.eval("history.back()").map_err(|e| e.to_string()),
        #[cfg(windows)]
        "forward" => with_core(&view, |_, core| {
            // SAFETY: native COM navigation on the UI thread that owns this webview.
            let _ = unsafe { core.GoForward() };
        }),
        #[cfg(not(windows))]
        "forward" => view.eval("history.forward()").map_err(|e| e.to_string()),
        "reload" => view.reload().map_err(|e| e.to_string()),
        #[cfg(windows)]
        "stop" => with_core(&view, |_, core| {
            // SAFETY: native COM stop on the UI thread that owns this webview.
            let _ = unsafe { core.Stop() };
        }),
        #[cfg(not(windows))]
        "stop" => view.eval("window.stop()").map_err(|e| e.to_string()),
        "focus" => view.set_focus().map_err(|e| e.to_string()),
        "exit_fullscreen" => {
            exit_fullscreen_if_tab(app, &resolved_id);
            Ok(())
        }
        "zoom" => view.set_zoom(clean_zoom(zoom.unwrap_or(1.0))).map_err(|e| e.to_string()),
        #[cfg(windows)]
        "devtools" => with_core(&view, |_, core| {
            // SAFETY: COM call on the UI thread that owns this webview.
            let _ = unsafe { core.OpenDevToolsWindow() };
        }),
        #[cfg(windows)]
        "mute" => with_core(&view, move |_, core| {
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
            use windows::core::Interface;
            if let Ok(core8) = core.cast::<ICoreWebView2_8>() {
                // SAFETY: COM call on the UI thread that owns this webview.
                let _ = unsafe { core8.SetIsMuted(muted.unwrap_or(true)) };
            }
        }),
        #[cfg(windows)]
        "sleep" => {
            let _ = view.hide();
            let (sl_app, sl_id) = (app.clone(), resolved_id);
            with_core(&view, move |_, core| {
                use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
                use webview2_com::TrySuspendCompletedHandler;
                use windows::core::Interface;
                if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                    let handler = TrySuspendCompletedHandler::create(Box::new(move |hr, ok| {
                        if hr.is_ok() && ok {
                            emit(&sl_app, &sl_id, json!({ "kind": "sleeping", "sleeping": true }));
                        }
                        Ok(())
                    }));
                    // SAFETY: COM call on the UI thread that owns this webview.
                    let _ = unsafe { core3.TrySuspend(&handler) };
                }
            })
        }
        #[cfg(not(windows))]
        "sleep" => {
            let _ = view.hide();
            emit(app, &resolved_id, json!({ "kind": "sleeping", "sleeping": true }));
            Ok(())
        }
        #[cfg(windows)]
        "print" => with_core(&view, |_, core| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2_16, COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER};
            use windows::core::Interface;
            if let Ok(core16) = core.cast::<ICoreWebView2_16>() {
                // SAFETY: COM call on the UI thread that owns this webview.
                let _ = unsafe { core16.ShowPrintUI(COREWEBVIEW2_PRINT_DIALOG_KIND_BROWSER) };
            }
        }),
        #[cfg(not(windows))]
        "print" => view.eval("try { window.print(); } catch {}").map_err(|e| e.to_string()),
        "pip" => view
            .eval("try { if (document.pictureInPictureElement) { document.exitPictureInPicture(); } else { const v = [...document.querySelectorAll('video')].find((x) => x.readyState >= 2 && !x.disablePictureInPicture) || document.querySelector('video'); if (v && v.requestPictureInPicture) v.requestPictureInPicture(); } } catch {}")
            .map_err(|e| e.to_string()),
        "media_pause" => view.eval(MEDIA_PAUSE_JS).map_err(|e| e.to_string()),
        "media_resume" => view.eval(MEDIA_RESUME_JS).map_err(|e| e.to_string()),
        "find" => {
            let q = query.unwrap_or_default();
            if q.is_empty() {
                view.eval("try { window.getSelection()?.removeAllRanges(); } catch {}").map_err(|e| e.to_string())
            } else {
                let q_json = serde_json::to_string(&q).unwrap_or_else(|_| "\"\"".into());
                let rev = if back.unwrap_or(false) { "true" } else { "false" };
                view.eval(format!("try {{ window.find({q_json}, false, {rev}, true, false, true, false); }} catch {{}}"))
                    .map_err(|e| e.to_string())
            }
        }
        "show_menu" => {
            let raw = query.as_deref().ok_or("missing menu payload")?;
            let parsed: Value = serde_json::from_str(raw).map_err(|e| format!("invalid menu json: {e}"))?;
            let payload_json = serde_json::to_string(&parsed).map_err(|e| e.to_string())?;
            // Reuse active nonce for submenu/level sync on the same tab so rapid hovers never race.
            let nonce = {
                let st = app.state::<NativeBrowser>();
                let mut slot = st.menu_nonce.lock().map_err(|_| "nonce lock".to_string())?;
                if let Some((t, existing)) = slot.as_ref() {
                    if t == &resolved_id {
                        existing.clone()
                    } else {
                        let fresh = gen_menu_nonce();
                        *slot = Some((resolved_id.clone(), fresh.clone()));
                        fresh
                    }
                } else {
                    let fresh = gen_menu_nonce();
                    *slot = Some((resolved_id.clone(), fresh.clone()));
                    fresh
                }
            };
            let nonce_json = serde_json::to_string(&nonce).unwrap_or_else(|_| "\"\"".into());
            view.eval(format!(
                "try {{ window.__hmdOverlayMenu && window.__hmdOverlayMenu.sync({payload_json}, {nonce_json}); }} catch {{}}"
            ))
            .map_err(|e| e.to_string())
        }
        "hover_menu" => {
            let raw = query.as_deref().unwrap_or("");
            let parts: Vec<i32> = raw.split(':').filter_map(|p| p.parse::<i32>().ok()).collect();
            if parts.len() >= 2 {
                let lvl = parts[0];
                let act = parts[1];
                let sub = parts.get(2).copied().unwrap_or(-1);
                view.eval(format!(
                    "try {{ window.__hmdOverlayMenu && window.__hmdOverlayMenu.focus({lvl}, {act}, {sub}); }} catch {{}}"
                ))
                .map_err(|e| e.to_string())
            } else {
                Ok(())
            }
        }
        "hide_menu" => {
            if let Ok(mut slot) = app.state::<NativeBrowser>().menu_nonce.lock() {
                *slot = None;
            }
            view.eval("try { window.__hmdOverlayMenu && window.__hmdOverlayMenu.hide(); } catch {}")
                .map_err(|e| e.to_string())
        }
        "restore_page_bars" => view
            .eval("try { window.__hmdPageDock && window.__hmdPageDock.restoreAll(); } catch {}")
            .map_err(|e| e.to_string()),
        "restore_page_bar" => {
            let edge = query.as_deref().unwrap_or("");
            if !matches!(edge, "top" | "left" | "right") {
                return Err("invalid page dock edge".into());
            }
            view.eval(format!("try {{ window.__hmdPageDock && window.__hmdPageDock.restoreEdge(\"{edge}\"); }} catch {{}}"))
                .map_err(|e| e.to_string())
        }
        "suppress_page_pulls" => {
            let raw = query.unwrap_or_default();
            let mut t = false;
            let mut l = false;
            let mut r = false;
            for part in raw.split(',') {
                match part.trim() {
                    "top" => t = true,
                    "left" => l = true,
                    "right" => r = true,
                    _ => {}
                }
            }
            view.eval(format!(
                "try {{ window.__hmdPageDock && window.__hmdPageDock.setSuppressedPulls({{top:{t},left:{l},right:{r}}}); }} catch {{}}"
            ))
            .map_err(|e| e.to_string())
        }
        "restore_page_state" => {
            let js = page_restore_js(query.as_deref().unwrap_or("")).ok_or_else(|| "invalid page state".to_string())?;
            view.eval(js).map_err(|e| e.to_string())
        }
        "autofill" => {
            let js = autofill_js(query.as_deref().unwrap_or("")).ok_or_else(|| "invalid autofill payload".to_string())?;
            view.eval(js).map_err(|e| e.to_string())
        }
        "page_bar_docking" => {
            let on = enabled.unwrap_or(true);
            view.eval(format!("try {{ window.__hmdPageDock && window.__hmdPageDock.setEnabled({on}); }} catch {{}}"))
                .map_err(|e| e.to_string())
        }
        _ => Err("unknown browser action".into()),
    }
}

// ==== Commands — downloads, settings and ad blocker ====
/// Live control of an active or pending-confirmation WebView2 download (`pause` | `resume` | `cancel` | `approve` | `reject`).
#[tauri::command]
pub fn browser_native_download_action(webview: Webview, id: String, action: String) -> Result<(), String> {
    only_host(&webview)?;
    if id.is_empty() || id.len() > 64 {
        return Err("invalid download id".into());
    }
    if !matches!(action.as_str(), "pause" | "resume" | "cancel" | "approve" | "reject") {
        return Err("unknown download action".into());
    }
    #[cfg(windows)]
    {
        let app = webview.app_handle().clone();
        let window = app.get_window(HOST).ok_or_else(|| "the main window is gone".to_string())?;
        window
            .run_on_main_thread(move || {
                ACTIVE_DOWNLOADS.with(|map| {
                    let mut m = map.borrow_mut();
                    match action.as_str() {
                        "approve" => {
                            if let Some(entry) = m.get_mut(&id) {
                                let mut total = 0i64;
                                // SAFETY: COM calls on UI STA thread owning the download operation.
                                unsafe {
                                    let _ = entry.op.TotalBytesToReceive(&mut total);
                                    wire_download_operation(
                                        &app,
                                        &entry.op,
                                        DownloadMeta {
                                            tab_id: &entry.tab_id,
                                            dl_id: &id,
                                            name: &entry.name,
                                            url: &entry.url,
                                            path: &entry.path,
                                            total_bytes: total.max(0),
                                        },
                                    );
                                    entry.args.take();
                                    if let Some(def) = entry.deferral.take() {
                                        let _ = def.Complete();
                                    }
                                }
                            }
                        }
                        "reject" => {
                            if let Some(mut entry) = m.remove(&id) {
                                // SAFETY: COM calls on UI STA thread owning the download operation.
                                unsafe {
                                    if let Some(args) = entry.args.take() {
                                        let _ = args.SetCancel(true);
                                    }
                                    if let Some(def) = entry.deferral.take() {
                                        let _ = def.Complete();
                                    }
                                }
                                emit(&app, &entry.tab_id, json!({ "kind": "download", "id": id, "state": "canceled", "name": entry.name, "url": entry.url }));
                            }
                        }
                        "pause" => {
                            if let Some(entry) = m.get(&id) {
                                // SAFETY: COM call on UI STA thread owning the download operation.
                                let _ = unsafe { entry.op.Pause() };
                                emit(&app, &entry.tab_id, json!({ "kind": "download", "id": id, "state": "paused", "name": entry.name, "url": entry.url }));
                            }
                        }
                        "resume" => {
                            if let Some(entry) = m.get(&id) {
                                // SAFETY: COM call on UI STA thread owning the download operation.
                                let _ = unsafe { entry.op.Resume() };
                                emit(&app, &entry.tab_id, json!({ "kind": "download", "id": id, "state": "resumed", "name": entry.name, "url": entry.url }));
                            }
                        }
                        "cancel" => {
                            if let Some(entry) = m.remove(&id) {
                                // SAFETY: COM call on UI STA thread owning the download operation.
                                let _ = unsafe { entry.op.Cancel() };
                                emit(&app, &entry.tab_id, json!({ "kind": "download", "id": id, "state": "canceled", "name": entry.name, "url": entry.url }));
                            }
                        }
                        _ => {}
                    }
                });
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Sync browser runtime configuration (tracking prevention, downloads folder, ask-confirm, popup policy, site permissions)
/// from the UI into Rust and live-apply tracking prevention across all open `browser-tab-*` webviews.
#[tauri::command]
pub fn browser_native_configure(
    webview: Webview,
    tracking_prevention: Option<String>,
    downloads_dir: Option<String>,
    ask_download_confirm: Option<bool>,
    popup_policy: Option<String>,
    page_bar_docking: Option<bool>,
    site_permissions: Option<HashMap<String, HashMap<String, String>>>,
    adblock: Option<AdblockConfig>,
) -> Result<(), String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    if let Some(cfg) = adblock {
        apply_adblock_config(app, &cfg);
    }
    let st = app.state::<NativeBrowser>();
    let mut new_tracking: Option<TrackingLevel> = None;
    if let Some(ref raw) = tracking_prevention {
        let lvl = parse_tracking_level(raw).ok_or_else(|| "invalid tracking prevention level".to_string())?;
        if let Ok(mut g) = st.tracking_level.lock() {
            *g = lvl;
        }
        new_tracking = Some(lvl);
    }
    if let Some(ref raw) = popup_policy {
        let mode = parse_popup_mode(raw).ok_or_else(|| "invalid popup policy".to_string())?;
        if let Ok(mut g) = st.popup_mode.lock() {
            *g = mode;
        }
    }
    if let Some(dir) = downloads_dir {
        let cleaned = dir.trim().to_string();
        if let Ok(mut g) = st.downloads_dir.lock() {
            *g = if cleaned.is_empty() { None } else { Some(cleaned) };
        }
    }
    if let Some(ask) = ask_download_confirm {
        st.ask_download_confirm.store(ask, Ordering::SeqCst);
    }
    if let Some(dock) = page_bar_docking {
        st.page_bar_docking.store(dock, Ordering::SeqCst);
        let js = format!("try {{ window.__hmdPageDock && window.__hmdPageDock.setEnabled({dock}); }} catch {{}}");
        for (label, view) in app.webviews() {
            if label.starts_with(TAB_PREFIX) {
                let _ = view.eval(&js);
            }
        }
    }
    if let Some(perms) = site_permissions {
        if let Ok(mut g) = st.site_permissions.lock() {
            *g = perms;
        }
    }
    #[cfg(windows)]
    if let Some(lvl) = new_tracking {
        for (label, view) in app.webviews() {
            if label.starts_with(TAB_PREFIX) {
                let _ = with_core(&view, move |_, core| {
                    // SAFETY: COM call on UI thread owning this tab webview.
                    unsafe { apply_tracking_level_core(core, lvl) };
                });
            }
        }
    }
    #[cfg(not(windows))]
    let _ = new_tracking;
    Ok(())
}

/// GPU-12: swap in new ad-block rules, re-register only the changed scoped filters on every tab / popup, and re-apply
/// the cosmetic style + CDP overflow list to every open tab (removed at once when disabled or the site is allowlisted).
fn apply_adblock_config(app: &AppHandle, cfg: &AdblockConfig) {
    let ab = app.state::<NativeBrowser>().adblock.clone();
    let next = build_adblock_rules(cfg);
    let new_scoped = next.scoped.clone();
    let Ok(old_scoped) = ab.rules.write().map(|mut g| std::mem::replace(&mut *g, next).scoped) else { return };
    ab.enabled.store(cfg.enabled, Ordering::SeqCst);
    ab.cosmetic.store(cfg.cosmetic_enabled.unwrap_or(true), Ordering::SeqCst);
    let gone: Vec<String> = old_scoped.iter().filter(|p| !new_scoped.contains(p)).cloned().collect();
    let added: Vec<String> = new_scoped.iter().filter(|p| !old_scoped.contains(p)).cloned().collect();
    for (label, view) in app.webviews() {
        if !(label.starts_with(TAB_PREFIX) || label.starts_with(POPUP_PREFIX)) {
            continue;
        }
        #[cfg(windows)]
        if !gone.is_empty() || !added.is_empty() {
            let (g, a) = (gone.clone(), added.clone());
            let _ = with_core(&view, move |_, core| {
                remove_adblock_filters(core, &g);
                add_adblock_filters(core, &a);
            });
        }
        if label.starts_with(TAB_PREFIX) {
            let url = view.url().map(|u| u.to_string()).unwrap_or_default();
            apply_adblock_to_page(&view, &ab, &url, true, true);
        }
    }
    #[cfg(not(windows))]
    let _ = (gone, added);
}

/// GPU-12 live counter + coverage for the Options card and the Browser ••• menu.
#[tauri::command]
pub fn browser_native_adblock_stats(webview: Webview) -> Result<Value, String> {
    only_host(&webview)?;
    let ab = webview.app_handle().state::<NativeBrowser>().adblock.clone();
    let (scoped, overflow, cosmetic, webkit) = ab
        .rules
        .read()
        .map(|r| (r.scoped.len(), r.overflow.len(), r.cosmetic_count, r.webkit_rules.as_ref().and_then(Value::as_array).map_or(0, Vec::len)))
        .unwrap_or_default();
    Ok(json!({
        "enabled": ab.enabled.load(Ordering::SeqCst),
        "cosmeticEnabled": ab.cosmetic.load(Ordering::SeqCst),
        "blocked": ab.blocked.load(Ordering::SeqCst),
        "scopedPatterns": scoped,
        "maxScopedPatterns": ADBLOCK_MAX_SCOPED_PATTERNS,
        "overflowPatterns": overflow,
        "cosmeticSelectors": cosmetic,
        "webkitRules": webkit,
        "engine": if cfg!(windows) { "webview2" } else { "webkit" },
    }))
}

// ==== Commands — fill pane, lens, clear data, save, source and picture ====
/// v2.3 universal Fill-Pane Theater: toggle the in-page `window.__hmdToggleFillPane()` (pure CSS inside the same
/// WebView2 — no new window, surface or overlay).
#[tauri::command]
pub fn browser_native_toggle_theater(webview: Webview, tab_id: Option<String>) -> Result<(), String> {
    only_host(&webview)?;
    let view = page(webview.app_handle(), tab_id.as_deref())?;
    view.eval("try { window.__hmdToggleFillPane && window.__hmdToggleFillPane(); } catch (e) {}").map_err(|e| e.to_string())
}

/// v2.3 Left Alt+Wheel over the Browser pane's host chrome: drive the page's native optical
/// `Emulation.setPageScaleFactor` directly, so the live page (and its video) is never frozen or hidden.
#[tauri::command]
pub fn browser_native_lens_zoom(webview: Webview, tab_id: Option<String>, step: String) -> Result<f64, String> {
    only_host(&webview)?;
    let app = webview.app_handle();
    let cmd = match step.as_str() {
        "in" => "hmd_lens:in",
        "out" => "hmd_lens:out",
        "reset" => "hmd_lens:reset",
        _ => return Err("unknown lens step".into()),
    };
    let id = match tab_id.as_deref() {
        Some(id) => validate_tab_id(Some(id))?,
        None => active_tab(app).unwrap_or_else(|| DEFAULT_TAB.to_string()),
    };
    let view = page(app, tab_id.as_deref())?;
    let next = {
        let st = app.state::<NativeBrowser>();
        let mut map = st.lens_scales.lock().map_err(|_| "lens state unavailable".to_string())?;
        let cur = map.get(&id).copied().unwrap_or(1.0);
        let n = step_lens_scale(cur, cmd).unwrap_or(cur);
        map.insert(id.clone(), n);
        n
    };
    #[cfg(windows)]
    with_core(&view, move |_, core| apply_lens_scale(core, next))?;
    #[cfg(not(windows))]
    let _ = view; // WebKit hook: optical page magnification lands with the macOS / Linux engine port.
    emit(app, &id, json!({ "kind": "lens", "scale": next }));
    Ok(next)
}

/// The regular Browser tabs data can be cleared through: `browser-tab-*` labels whose tab is not private. The app's own
/// `main` webview, pop-outs and `browser-popup-*` windows never qualify.
#[cfg_attr(not(windows), allow(dead_code))]
fn clearable_tab_labels(mut labels: Vec<String>, private: &HashSet<String>) -> Vec<String> {
    labels.retain(|l| l.strip_prefix(TAB_PREFIX).is_some_and(|id| !private.contains(id)));
    labels.sort();
    labels
}

/// Clear browsing data ONLY on the isolated `browser-profile-native` WebView2 profile (never touches HMD's UI storage!).
/// Ok(true) = WebView2 reported completion. Ok(false) = no regular tab is open (or nothing to clear), nothing was done.
#[tauri::command]
pub async fn browser_native_clear_data(webview: Webview, kinds: Vec<String>, since_ms: Option<f64>) -> Result<bool, String> {
    only_host(&webview)?;
    let app = webview.app_handle().clone();
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile2, ICoreWebView2_13, COREWEBVIEW2_BROWSING_DATA_KINDS,
            COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_DOM_STORAGE, COREWEBVIEW2_BROWSING_DATA_KINDS_BROWSING_HISTORY,
            COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE, COREWEBVIEW2_BROWSING_DATA_KINDS_COOKIES,
            COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE, COREWEBVIEW2_BROWSING_DATA_KINDS_DOWNLOAD_HISTORY,
        };
        use webview2_com::ClearBrowsingDataCompletedHandler;
        use windows::core::{Interface, BOOL};

        let mut mask = 0i32;
        for k in &kinds {
            match k.as_str() {
                "cache" => mask |= COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE.0 | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE.0,
                "cookies" => mask |= COREWEBVIEW2_BROWSING_DATA_KINDS_COOKIES.0,
                "storage" => mask |= COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_DOM_STORAGE.0,
                "history" => mask |= COREWEBVIEW2_BROWSING_DATA_KINDS_BROWSING_HISTORY.0,
                "downloads" => mask |= COREWEBVIEW2_BROWSING_DATA_KINDS_DOWNLOAD_HISTORY.0,
                _ => {}
            }
        }
        if mask == 0 {
            return Ok(false);
        }
        // Only ever clear through a regular `browser-tab-*` webview (which owns `browser-profile-native`), NEVER `main`,
        // and never a private tab: its throwaway profile would report success while the real data stays.
        let private = app.state::<NativeBrowser>().private_tabs.lock().map_err(|_| "the built-in browser is not available".to_string())?.clone();
        let views: Vec<Webview> =
            clearable_tab_labels(app.webviews().into_keys().collect(), &private).iter().filter_map(|l| app.get_webview(l)).collect();
        if views.is_empty() {
            return Ok(false);
        }
        let now_sec = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs_f64())
            .unwrap_or(0.0);
        let start_sec = match since_ms {
            Some(ms) if ms.is_finite() && ms > 0.0 => (ms / 1000.0).min(now_sec),
            _ => 0.0,
        };
        let end_sec = now_sec + 3600.0;
        tauri::async_runtime::spawn_blocking(move || {
            let deadline = Instant::now() + CLEAR_DATA_TIMEOUT;
            for view in views {
                // Some(result) = clearing ended; None = WebView2 itself says this profile is private: try the next tab
                let (tx, rx) = std::sync::mpsc::channel::<Option<Result<(), String>>>();
                let asked = with_core(&view, move |_, core| {
                    let reply = tx.clone();
                    // SAFETY: COM calls on the UI thread that owns this `browser-profile-native` webview.
                    let res = unsafe {
                        core.cast::<ICoreWebView2_13>().and_then(|c13| c13.Profile()).and_then(|p| {
                            let mut in_private = BOOL(1);
                            p.IsInPrivateModeEnabled(&mut in_private)?;
                            if in_private.as_bool() {
                                let _ = reply.send(None);
                                return Ok(());
                            }
                            let handler = ClearBrowsingDataCompletedHandler::create(Box::new(move |hr| {
                                let _ = reply.send(Some(hr.map_err(|e| e.to_string())));
                                Ok(())
                            }));
                            p.cast::<ICoreWebView2Profile2>()?.ClearBrowsingDataInTimeRange(
                                COREWEBVIEW2_BROWSING_DATA_KINDS(mask),
                                start_sec,
                                end_sec,
                                &handler,
                            )
                        })
                    };
                    if let Err(e) = res {
                        let _ = tx.send(Some(Err(e.to_string())));
                    }
                });
                if asked.is_err() {
                    continue; // the tab closed in between
                }
                match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(Some(done)) => return done.map(|()| true),
                    Ok(None) => {}
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => return Err("clearing browsing data timed out".to_string()),
                    Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return Err("the tab closed before its data was cleared".to_string()),
                }
            }
            Ok(false)
        })
        .await
        .map_err(|e| format!("built-in browser: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (app, kinds, since_ms);
        Ok(false)
    }
}

/// Capture an MHTML snapshot of the active tab (`Ctrl+S` -> Save Page via CDP `Page.captureSnapshot`).
#[tauri::command]
pub async fn browser_native_save_page(webview: Webview, tab_id: Option<String>) -> Result<String, String> {
    only_host(&webview)?;
    let app = webview.app_handle().clone();
    let view = page(&app, tab_id.as_deref())?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let val = call_cdp(&view, "Page.captureSnapshot", r#"{"format":"mhtml"}"#.into(), CDP_TIMEOUT)?;
            val["data"].as_str().map(str::to_string).ok_or_else(|| "could not snapshot page".to_string())
        })
        .await
        .map_err(|e| format!("built-in browser: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = view;
        Err("save page requires Windows WebView2".into())
    }
}

/// Fetch raw HTML document source of the active tab (`Ctrl+U` -> View Source via CDP `Page.getResourceContent`).
#[tauri::command]
pub async fn browser_native_view_source(webview: Webview, tab_id: Option<String>) -> Result<String, String> {
    only_host(&webview)?;
    let app = webview.app_handle().clone();
    let view = page(&app, tab_id.as_deref())?;
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let tree = call_cdp(&view, "Page.getResourceTree", "{}".into(), CDP_TIMEOUT)?;
            let frame_id = tree["frameTree"]["frame"]["id"].as_str().ok_or_else(|| "no main frame".to_string())?;
            let url = tree["frameTree"]["frame"]["url"].as_str().ok_or_else(|| "no frame url".to_string())?;
            let params = json!({ "frameId": frame_id, "url": url }).to_string();
            let res = call_cdp(&view, "Page.getResourceContent", params, CDP_TIMEOUT)?;
            res["content"].as_str().map(str::to_string).ok_or_else(|| "could not read page source".to_string())
        })
        .await
        .map_err(|e| format!("built-in browser: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = view;
        Err("view source requires Windows WebView2".into())
    }
}

/// Data URL of the page as it looks right now: a PNG for "To Chat" and "Annotate", or with `quick` the fast JPEG still
/// shown under menus and dialogs.
#[tauri::command]
pub async fn browser_native_capture(webview: Webview, tab_id: Option<String>, quick: Option<bool>) -> Result<String, String> {
    only_host(&webview)?;
    let app = webview.app_handle().clone();
    let view = page(&app, tab_id.as_deref())?;
    let shown = {
        let st = app.state::<NativeBrowser>();
        let in_front = tab_id.is_none() || tab_id == active_tab(&app);
        in_front && st.wanted.load(Ordering::SeqCst) && !st.tiny.load(Ordering::SeqCst)
    };
    if !shown {
        return Err("the page is not visible right now".into()); // a hidden page never paints: the capture would hang
    }
    tauri::async_runtime::spawn_blocking(move || {
        if quick == Some(true) {
            return quick_still(&view, CAPTURE_TIMEOUT).ok_or_else(|| "could not capture the page".to_string());
        }
        let _ = view.eval(PAINT_NUDGE_JS);
        capture_preview_png(&view, CAPTURE_TIMEOUT)
            .map(|png| format!("data:image/png;base64,{}", base64(&png)))
            .ok_or_else(|| "could not capture the page".to_string())
    })
    .await
    .map_err(|e| format!("built-in browser: {e}"))?
}

// ==== Agent browsing — page summary, checks before a step, and the step itself (BRW-08, BRW-09) ====

/// v2.5.3 (BRW-09): true for any background agent tab id (`agent-<suffix>`).
#[cfg_attr(not(windows), allow(dead_code))]
fn is_agent_opener(id: &str) -> bool {
    id.len() > AGENT_TAB_PREFIX.len() && id.starts_with(AGENT_TAB_PREFIX)
}

/// v2.5.3 (BRW-08): verify the live origin matches the server-approved expectedOrigin.
#[cfg_attr(not(windows), allow(dead_code))]
fn origin_mismatch(expected: Option<&str>, live: &str) -> Result<Option<String>, String> {
    let Some(exp) = expected.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err("agent step needs its approved origin".into());
    };
    if exp == live {
        Ok(None)
    } else {
        Ok(Some(live.to_string()))
    }
}

/// v2.5.3 (BRW-04): escalate empty / download preflight verdicts on sign-in / OAuth pages to once-only `password`.
#[cfg_attr(not(windows), allow(dead_code))]
fn escalate_sign_in(pre: &mut Value) {
    let kind = pre["kind"].as_str().unwrap_or("");
    if !kind.is_empty() && kind != "download" {
        return;
    }
    let Some(href) = pre["href"].as_str() else { return; };
    let Ok(parsed) = Url::parse(href) else { return; };
    if !is_sign_in_page(&parsed) {
        return;
    }
    pre["kind"] = json!("password");
    let detail = pre["detail"].as_str().unwrap_or("");
    pre["detail"] = json!(format!("sign-in / consent page: {detail}"));
}

#[cfg(windows)]
fn url_origin(raw: &str) -> Option<String> {
    let u = Url::parse(raw).ok()?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return None;
    }
    Some(u.origin().ascii_serialization())
}

#[cfg(windows)]
fn agent_origin_gate(view: &Webview, expected: Option<&str>, action: &'static str) -> Result<Option<Value>, String> {
    let live = agent_eval_isolated(view, "String(location.origin)")?
        .as_str()
        .unwrap_or("")
        .to_string();
    match origin_mismatch(expected, &live)? {
        None => Ok(None),
        Some(actual) => Ok(Some(json!({ "ok": false, "needsOrigin": actual, "action": action }))),
    }
}

/// Read-only page summary for agents. Never reads form field contents (`.value`); only tags elements with a stable
/// `data-hmd-ref` number so later actions can target them.
#[cfg_attr(not(windows), allow(dead_code))]
const AGENT_SNAPSHOT_JS: &str = r#"(function(){
var out={url:'',title:'',text:'',textLength:0,status:0,signIn:false,links:[],interactive:[]};
try{out.url=String(location.href);out.title=String(document.title||'');}catch(e){}
try{var nav=performance.getEntriesByType&&performance.getEntriesByType('navigation')[0];if(nav&&typeof nav.responseStatus==='number')out.status=nav.responseStatus;}catch(e){}
try{out.signIn=!!document.querySelector('input[type="password" i]');}catch(e){}
var clip=function(s,n){s=String(s==null?'':s).replace(/\s+/g,' ').trim();return s.length>n?s.slice(0,n):s;};
var shown=function(el){try{var r=el.getBoundingClientRect();if(r.width<=0||r.height<=0)return false;var cs=getComputedStyle(el);return cs.visibility!=='hidden'&&cs.display!=='none'&&parseFloat(cs.opacity)!==0;}catch(e){return false;}};
try{var raw=document.body?String(document.body.innerText||''):'';
var clean=raw.replace(/[ \t ]+/g,' ').replace(/ *\n[ \n]*/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
out.textLength=clean.length;out.text=clean.length>12288?clean.slice(0,12288):clean;}catch(e){}
try{var seen={};var as=document.querySelectorAll('a[href]');
for(var i=0;i<as.length&&out.links.length<40;i++){var a=as[i];var href=String(a.href||'');
if(!/^https?:\/\//i.test(href)||href.length>500||seen[href]||!shown(a))continue;seen[href]=1;
out.links.push({text:clip(a.innerText||a.getAttribute('aria-label')||a.getAttribute('title'),120),href:href});}}catch(e){}
try{var max=0;var tagged=document.querySelectorAll('[data-hmd-ref]');
for(var j=0;j<tagged.length;j++){var v=parseInt(tagged[j].getAttribute('data-hmd-ref'),10);if(v>max)max=v;}
var taken={};
var els=document.querySelectorAll('a[href],button,input:not([type="hidden" i]),textarea,select,[role="button"],[role="link"],[contenteditable="true"],[contenteditable=""],summary');
for(var k=0;k<els.length&&out.interactive.length<60;k++){var el=els[k];if(!shown(el))continue;
var ref=el.getAttribute('data-hmd-ref');var n=parseInt(ref,10);
if(!(n>0)||String(n)!==ref||taken[n]){max+=1;n=max;el.setAttribute('data-hmd-ref',String(n));}taken[n]=1;
var tag=el.tagName.toLowerCase();var type=tag==='input'?String(el.type||'').toLowerCase():String(el.getAttribute('type')||'').toLowerCase();
var field=tag==='input'||tag==='textarea'||tag==='select';
var name=el.getAttribute('aria-label')||'';
if(!name&&!field)name=el.innerText||'';
if(!name)name=el.getAttribute('placeholder')||'';
if(!name&&el.labels&&el.labels.length)name=el.labels[0].innerText||'';
if(!name&&tag==='input'&&/^(submit|button|reset)$/.test(type))name=el.getAttribute('value')||'';
if(!name)name=el.getAttribute('title')||el.getAttribute('name')||'';
out.interactive.push({ref:n,tag:tag,type:type,role:el.getAttribute('role')||'',name:clip(name,80),selector:'[data-hmd-ref="'+n+'"]'});}}catch(e){}
return out;})()"#;

/// Page load state polled after an agent navigation.
#[cfg(windows)]
const AGENT_LOAD_STATE_JS: &str =
    "({href:String(location.href),title:String(document.title||''),ready:document.readyState==='complete'&&location.href!=='about:blank'})";

#[cfg(windows)]
const AGENT_SHOT_TIMEOUT: Duration = Duration::from_millis(2500);
#[cfg(windows)]
const AGENT_LOAD_TIMEOUT: Duration = Duration::from_secs(15);
const AGENT_NO_PAGE: &str = "the agent tab has no page yet — navigate first";

/// Preflight for click / type: find the element, scroll it to the middle, and classify whether acting on it is
/// sensitive (`password` / `download` / `purchase`). Only for `type` (and only when allowed) is it focused.
#[cfg_attr(not(windows), allow(dead_code))]
fn agent_preflight_js(sel: &str, focus_if_allowed: bool, approved: bool, approved_kind: Option<&str>) -> String {
    let sel = js_str(sel);
    let ak = approved_kind.map(js_str).unwrap_or_else(|| "''".into());
    format!(
        r#"(function(){{var el=document.querySelector({sel});if(!el)return {{found:false}};
try{{el.scrollIntoView({{block:'center',inline:'center',behavior:'instant'}});}}catch(e){{}}
var r=el.getBoundingClientRect();var tag=el.tagName.toLowerCase();
var type=String(el.getAttribute('type')||'').toLowerCase();var ac=String(el.getAttribute('autocomplete')||'').toLowerCase();
var ident=String((el.getAttribute('name')||'')+' '+(el.id||''));
var kind='';
if((tag==='input'&&type==='password')||ac.indexOf('password')>=0||ac.indexOf('cc-')>=0||ac.indexOf('one-time-code')>=0||/passw|cvv|cvc|card.?num|otp|2fa|mfa|one.?time/i.test(ident))kind='password';
if(!kind){{var a=el.closest?el.closest('a[href]'):null;if(a){{if(a.hasAttribute('download'))kind='download';else{{try{{var p=new URL(a.href,location.href).pathname.toLowerCase();if(/\.(exe|msi|zip|dmg|apk|bat|cmd|ps1|scr|7z|rar|iso)$/.test(p))kind='download';}}catch(e){{}}}}}}}}
var c=(el.closest&&el.closest('button,a[href],input,[role="button"],[role="link"]'))||el;
var ctype=String(c.getAttribute('type')||'').toLowerCase();
var words=String(c.innerText||'').slice(0,200)+' '+(c.getAttribute('aria-label')||'')+' '+(c.getAttribute('title')||'')+' '+((c.tagName==='INPUT'&&/^(submit|button)$/.test(ctype))?(c.getAttribute('value')||''):'');
if(kind!=='password'&&/\b(buy|check[\s-]*out|purchase|pay|payment|place order|subscribe|confirm payment|complete order)\b/i.test(words))kind='purchase';
if(!kind&&/\b(authori[sz]e|grant access|allow access|continue as)\b/i.test(words))kind='password';
var editable=tag==='textarea'||(tag==='input'&&!/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(type))||!!el.isContentEditable;
var label=String(el.getAttribute('aria-label')||el.getAttribute('placeholder')||(tag==='input'?'':el.innerText)||el.getAttribute('title')||'').replace(/\s+/g,' ').trim().slice(0,60);
var detail=tag+(type?'[type='+type+']':'')+(label?' "'+label+'"':'');
var okKind=!kind||({approved}&&(!{ak}||{ak}===kind));
if({focus}&&editable&&okKind){{try{{el.focus();}}catch(e){{}}}}
return {{found:true,visible:r.width>0&&r.height>0,x:r.left+r.width/2,y:r.top+r.height/2,kind:kind,detail:detail,editable:editable,href:String(location.href)}};}})()"#,
        focus = focus_if_allowed,
        approved = approved,
        ak = ak,
    )
}

/// v2.5.1 (BRW-04): what would Enter / Space / a typed line break set off? Finds the focused element (through open shadow
/// roots and same-origin frames) or the element about to be typed into, plus the form's default submit control, and
/// classifies them like `agent_preflight_js`. When the focus cannot be resolved (nothing focused, a cross-origin frame, a
/// closed shadow root) any purchase / password signal on the page counts, so it fails closed. `target` names the page
/// load, the element and the control, and binds the user's approval. `__MODE__` = "enter" | "space" | "newline".
#[cfg_attr(not(windows), allow(dead_code))]
const AGENT_SUBMIT_JS: &str = r#"(function(mode,sel){
var BUY=/\b(buy|check[\s-]*out|purchase|pay|payment|place order|subscribe|confirm payment|complete order)\b/i;
var CONSENT=/\b(authori[sz]e|grant access|allow access|continue as)\b/i;
var BUY_URL=/(?:^|[\/_.-])(?:check-?out|purchase|payments?|pay|buy(?:-?now)?|place-?order|complete-?order|subscribe)(?=$|[\/_.-])/i;
var FILE=/\.(exe|msi|zip|dmg|apk|bat|cmd|ps1|scr|7z|rar|iso)$/i;
var CONTROL='button,a[href],input[type="submit" i],input[type="button" i],input[type="image" i],[role="button"],[role="link"],summary';
var getAttr=Element.prototype.getAttribute;
var attr=function(e,n){return String(getAttr.call(e,n)||'');};
var tagOf=function(e){return String(e.localName||'').toLowerCase();};
var pathOf=function(u){try{return new URL(u,location.href).pathname;}catch(e){return '';}};
var words=function(e){var t=attr(e,'type').toLowerCase();
return (String(e.innerText||e.textContent||'').slice(0,200)+' '+attr(e,'aria-label')+' '+attr(e,'title')+' '+(tagOf(e)==='input'&&/^(submit|button|image)$/.test(t)?attr(e,'value')+' '+attr(e,'alt'):'')).replace(/\s+/g,' ').trim();};
var secret=function(e){if(!/^(input|textarea|select)$/.test(tagOf(e)))return false;var ac=attr(e,'autocomplete').toLowerCase();
return attr(e,'type').toLowerCase()==='password'||ac.indexOf('password')>=0||ac.indexOf('cc-')>=0||ac.indexOf('one-time-code')>=0||/passw|cvv|cvc|card.?num|otp|2fa|mfa|one.?time/i.test(attr(e,'name')+' '+attr(e,'id'));};
var download=function(e){var a=e.closest('a[href]');return !!a&&(a.hasAttribute('download')||FILE.test(pathOf(attr(a,'href'))));};
var where=function(e){var out=[];while(e){var p=e.parentNode;if(!p)break;out.unshift(tagOf(e)+':'+Array.prototype.indexOf.call(p.children||[],e));
if(p.nodeType===9){try{e=p.defaultView.frameElement;}catch(x){e=null;}}else e=p.nodeType===11?p.host:p;}return out.join('>');};
var el=null;var lost=false;
if(sel!==null){el=document.querySelector(sel);if(!el)return {found:false};}
else{el=document.activeElement;for(;;){
if(!el||el===el.ownerDocument.body||el===el.ownerDocument.documentElement){lost=true;break;}
if(el.shadowRoot){if(!el.shadowRoot.activeElement)break;el=el.shadowRoot.activeElement;continue;}
if(/^(iframe|frame|object|embed|fencedframe)$/.test(tagOf(el))){var d=null;try{d=el.contentDocument;}catch(e){}if(!d){lost=true;break;}el=d.activeElement;continue;}
if(tagOf(el).indexOf('-')>0&&!el.isContentEditable)lost=true;
break;}}
var kind='';var ctrl=null;var form=null;var action='';
if(lost){
var buy=BUY_URL.test(location.pathname);var pass=false;
var scan=function(root){var all=root.querySelectorAll('*');for(var i=0;i<all.length&&!buy;i++){var e=all[i];
if(secret(e))pass=true;
if(e.matches(CONTROL)&&BUY.test(words(e)))buy=true;
if(tagOf(e)==='iframe'){var f=attr(e,'title')+' '+attr(e,'name');if(BUY.test(f)||BUY_URL.test(pathOf(attr(e,'src'))))buy=true;var fd=null;try{fd=e.contentDocument;}catch(x){}if(fd)scan(fd);}
if(e.shadowRoot)scan(e.shadowRoot);}};
scan(document);kind=buy?'purchase':pass?'password':'';
}else{
ctrl=el.closest(CONTROL);
var field=/^(input|textarea|select)$/.test(tagOf(el))||el.isContentEditable;
if(!ctrl&&!field)ctrl=el;
if(mode!=='space'){
form=el.form||(ctrl&&ctrl.form)||el.closest('form');
if(form){
var isSubmit=function(c){var t=attr(c,'type').toLowerCase();return tagOf(c)==='button'?(t!=='button'&&t!=='reset'):tagOf(c)==='input'&&(t==='submit'||t==='image');};
if(!ctrl){
var own=Object.getOwnPropertyDescriptor(HTMLFormElement.prototype,'elements').get.call(form);
var subs=Array.prototype.filter.call(own,isSubmit).concat(Array.prototype.slice.call(Element.prototype.querySelectorAll.call(form,'input[type="image" i]')));
subs.sort(function(a,b){return a.compareDocumentPosition(b)&4?-1:1;});
ctrl=subs[0]||null;
if(ctrl&&!words(ctrl))ctrl=subs.filter(function(c){return BUY.test(words(c));})[0]||ctrl;
}
if(!ctrl||isSubmit(ctrl))action=pathOf((ctrl&&attr(ctrl,'formaction'))||attr(form,'action')||location.href);
}else if(field)action=location.pathname;
}
if((ctrl&&BUY.test(words(ctrl)))||BUY_URL.test(action))kind='purchase';
else if(mode!=='newline'&&secret(el))kind='password';
else if(ctrl&&download(ctrl))kind='download';
if(!kind&&ctrl&&CONSENT.test(words(ctrl)))kind='password';
}
var name=function(e){var t=attr(e,'type');var l=(attr(e,'aria-label')||attr(e,'placeholder')||(/^(input|textarea|select)$/.test(tagOf(e))?'':words(e))).slice(0,60);return tagOf(e)+(t?'[type='+t+']':'')+(l?' "'+l+'"':'');};
var detail=(mode==='space'?'Space':mode==='enter'?'Enter':'a line break')+(lost?' with no readable focus':' on '+name(el))+(ctrl&&ctrl!==el?' (submits "'+words(ctrl).slice(0,60)+'")':'');
return {found:true,kind:kind,detail:detail,href:String(location.href),
target:JSON.stringify([performance.timeOrigin,mode,lost?'':where(el),ctrl?where(ctrl):'',ctrl?words(ctrl):'',action])};
})(__MODE__,__SEL__)"#;

#[cfg_attr(not(windows), allow(dead_code))]
fn agent_submit_js(mode: &str, sel: Option<&str>) -> String {
    // __SEL__ goes last: a selector that contains a placeholder is never expanded again
    AGENT_SUBMIT_JS.replacen("__MODE__", &js_str(mode), 1).replacen("__SEL__", &sel.map_or_else(|| "null".into(), js_str), 1)
}

// ==== Agent browsing — read the page in a separate script world, then act ====
/// `Runtime.evaluate` returning the value; a page exception becomes an error.
#[cfg(windows)]
fn agent_eval(view: &Webview, expr: &str, context_id: Option<i64>, timeout: Duration) -> Result<Value, String> {
    let mut params = json!({ "expression": expr, "returnByValue": true });
    if let Some(id) = context_id {
        params["contextId"] = json!(id);
    }
    let reply = call_cdp(view, "Runtime.evaluate", params.to_string(), timeout)?;
    if let Some(ex) = reply.get("exceptionDetails") {
        let msg = ex["exception"]["description"].as_str().or_else(|| ex["text"].as_str()).unwrap_or("script error");
        let first: String = msg.lines().next().unwrap_or("script error").chars().take(200).collect();
        return Err(format!("the page rejected that: {first}"));
    }
    Ok(reply["result"]["value"].clone())
}

/// Evaluate in an isolated world (page scripts cannot tamper with our DOM helpers); main world if that fails.
#[cfg(windows)]
fn agent_eval_isolated(view: &Webview, expr: &str) -> Result<Value, String> {
    let context = call_cdp(view, "Page.getFrameTree", "{}".into(), CDP_TIMEOUT).ok().and_then(|tree| {
        let frame = tree["frameTree"]["frame"]["id"].as_str()?.to_string();
        let params = json!({ "frameId": frame, "worldName": "hmd-agent" }).to_string();
        call_cdp(view, "Page.createIsolatedWorld", params, CDP_TIMEOUT).ok()?["executionContextId"].as_i64()
    });
    agent_eval(view, expr, context, CDP_TIMEOUT)
}

/// Text snapshot of an agent's page, plus a best-effort JPEG (`null` when it cannot be taken quickly).
#[cfg(windows)]
fn snapshot_blocking(view: &Webview, shot: bool) -> Result<Value, String> {
    let mut snap = agent_eval_isolated(view, AGENT_SNAPSHOT_JS)?;
    if !snap.is_object() {
        return Err("could not read the page".into());
    }
    let mut picture = if shot {
        call_cdp(view, "Page.captureScreenshot", r#"{"format":"jpeg","quality":70}"#.into(), AGENT_SHOT_TIMEOUT)
            .ok()
            .and_then(|v| v["data"].as_str().filter(|d| !d.is_empty()).map(|d| format!("data:image/jpeg;base64,{d}")))
    } else {
        None
    };
    if picture.is_some() {
        let snap_origin = snap["url"].as_str().and_then(url_origin);
        let post_origin = agent_eval_isolated(view, "String(location.origin)")
            .ok()
            .and_then(|v| v.as_str().map(str::to_string));
        if snap_origin.is_none() || post_origin != snap_origin {
            picture = None;
        }
    }
    snap["screenshot"] = picture.map_or(Value::Null, Value::String);
    Ok(snap)
}

/// Navigate an agent tab, building its page in the background (hidden, muted, never private, never brought to the
/// front) when it has none yet; then wait (bounded) for the load to finish.
#[cfg(windows)]
fn agent_navigate(app: &AppHandle, id: &str, url: Url, port: u16) -> Result<Value, String> {
    let fallback_url = url.to_string();
    let view = match tab_view(app, id) {
        Some(view) => {
            view.navigate(url).map_err(|e| e.to_string())?;
            view
        }
        None => {
            let t = Instant::now();
            while !app.state::<Shell>().revealed.load(Ordering::SeqCst) {
                if t.elapsed() > REVEAL_WAIT {
                    return Err("the window is still starting".to_string());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let st = app.state::<NativeBrowser>();
            let _one = st.opening.lock().map_err(|_| "the built-in browser is not available".to_string())?;
            if let Some(view) = tab_view(app, id) {
                view.navigate(url).map_err(|e| e.to_string())?;
                view
            } else {
                {
                    let mut tabs = st.open_tabs.lock().map_err(|_| "the built-in browser is not available".to_string())?;
                    reserve(&mut tabs, id)?;
                }
                if let Ok(mut opts) = st.pending_opts.lock() {
                    *opts = PendingCreateOpts { muted: true, private: false };
                }
                // The docked page size (so the layout matches what the user would see), but built off-screen and
                // hidden right away: the tab in front is never covered, hijacked or flashed over.
                let size = st.last_bounds.lock().ok().and_then(|g| *g).filter(|p| !p.tiny).unwrap_or_else(|| clean_bounds(0.0, 0.0, 1280.0, 800.0));
                let at = clean_bounds(-32_000.0, -32_000.0, size.w, size.h);
                let view = create(app, id, url, port, at).inspect_err(|_| forget(app, id))?;
                let _ = view.hide();
                if !is_open(app, id) {
                    let _ = view.close();
                    return Err("the tab was closed".to_string());
                }
                view
            }
        }
    };
    std::thread::sleep(Duration::from_millis(300));
    let t = Instant::now();
    let mut state = Value::Null;
    let mut loaded = false;
    loop {
        if let Ok(v) = agent_eval(&view, AGENT_LOAD_STATE_JS, None, Duration::from_millis(2000)) {
            loaded = v["ready"].as_bool() == Some(true);
            state = v;
            if loaded {
                break;
            }
        }
        if t.elapsed() >= AGENT_LOAD_TIMEOUT {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let href = state["href"].as_str().map(str::to_string).unwrap_or(fallback_url);
    let title = state["title"].as_str().unwrap_or("").to_string();
    Ok(json!({ "ok": true, "action": "navigate", "url": href, "title": title, "loaded": loaded }))
}

/// Run one validated non-navigate step against an existing agent page.
#[cfg(windows)]
fn agent_run_step(app: &AppHandle, id: &str, view: &Webview, action: &'static str, step: AgentStep, shot: bool) -> Result<Value, String> {
    let menu_closed = || -> Result<(), String> {
        let st = app.state::<NativeBrowser>();
        let open = st.menu_nonce.lock().map_or(true, |g| menu_open_in(&g, id));
        if open { Err("a Hivemind menu is open on this page: try again when it is closed".into()) } else { Ok(()) }
    };
    if matches!(step, AgentStep::Click { .. } | AgentStep::Type { .. } | AgentStep::PressKey { .. } | AgentStep::Scroll { .. }) {
        menu_closed()?;
    }
    let nb_state = app.state::<NativeBrowser>();
    let approvals = || nb_state.agent_approvals.lock().map_err(|_| "the built-in browser is not available".to_string());
    // Every step ends whatever this tab asked before: an approval only ever fits the very next call.
    let asked = approvals()?.remove(id);
    // Some(answer) = stop and ask the user; the question is remembered so only this exact target can be approved.
    let submit_gate = |mode: &str, sel: Option<&str>, grant: &AgentGrant| -> Result<Option<Value>, String> {
        let mut pre = agent_eval_isolated(view, &agent_submit_js(mode, sel))?;
        if pre["found"].as_bool() != Some(true) {
            return Err("no element matches that selector".into());
        }
        escalate_sign_in(&mut pre);
        let (Some(kind), Some(target), Some(href)) = (pre["kind"].as_str(), pre["target"].as_str(), pre["href"].as_str()) else {
            return Err("could not check what that key would do".into());
        };
        let now = AgentApproval { kind: kind.to_string(), target: target.to_string() };
        if grant_covers(&now, href, grant, asked.as_ref()) {
            return Ok(None);
        }
        approvals()?.insert(id.to_string(), now);
        Ok(Some(json!({ "ok": false, "needsApproval": kind, "detail": pre["detail"], "action": action })))
    };
    let needs_approval = |pre: &Value| json!({ "ok": false, "needsApproval": pre["kind"], "detail": pre["detail"], "action": action });
    // A page can change between the approval and the click, so the target is read again right before the step.
    let preflight = |sel: &str, focus: bool, approved: bool, approved_kind: Option<&str>| -> Result<Value, String> {
        let mut pre = agent_eval_isolated(view, &agent_preflight_js(sel, focus, approved, approved_kind))?;
        if pre["found"].as_bool() != Some(true) {
            return Err("no element matches that selector".into());
        }
        escalate_sign_in(&mut pre);
        Ok(pre)
    };
    let is_allowed_sensitive = |pre: &Value, approved: bool, approved_kind: Option<&str>| -> bool {
        let Some(kind) = pre["kind"].as_str().filter(|k| !k.is_empty()) else { return true; };
        approved && match approved_kind { Some(ak) => ak == kind, None => true }
    };
    match step {
        AgentStep::Click { sel, approved, approved_kind } => {
            let pre = preflight(&sel, false, approved, approved_kind.as_deref())?;
            if !is_allowed_sensitive(&pre, approved, approved_kind.as_deref()) {
                return Ok(needs_approval(&pre));
            }
            if pre["visible"].as_bool() != Some(true) {
                return Err("that element is not visible".into());
            }
            let (x, y) = (pre["x"].as_f64().unwrap_or(0.0), pre["y"].as_f64().unwrap_or(0.0));
            menu_closed()?;
            for (kind, button, buttons) in [("mouseMoved", "none", 0), ("mousePressed", "left", 1), ("mouseReleased", "left", 0)] {
                let mut params = json!({ "type": kind, "x": x, "y": y, "button": button, "buttons": buttons });
                if kind != "mouseMoved" {
                    params["clickCount"] = json!(1);
                }
                call_cdp(view, "Input.dispatchMouseEvent", params.to_string(), CDP_TIMEOUT)?;
            }
            Ok(json!({ "ok": true, "action": action, "x": x, "y": y }))
        }
        AgentStep::Type { sel, text, grant } => {
            // a hidden background page is never OS-focused: let it act focused so the insert lands (best effort)
            let _ = call_cdp(view, "Emulation.setFocusEmulationEnabled", r#"{"enabled":true}"#.into(), CDP_TIMEOUT);
            let (approved, approved_kind) = (grant.approved, grant.kind.as_deref());
            if has_line_break(&text) {
                // a line break can submit the form: that is checked like Enter, before anything is focused or typed
                if let Some(ask) = submit_gate("newline", Some(&sel), &grant)? {
                    let field = preflight(&sel, false, false, None)?;
                    if field["kind"].as_str().is_some_and(|k| !k.is_empty() && ask["needsApproval"] != k) {
                        let _ = approvals()?.remove(id);
                        return Err("type this field without a line break, then press Enter as its own step (each needs its own approval)".into());
                    }
                    return Ok(ask);
                }
            }
            let pre = preflight(&sel, true, approved, approved_kind)?;
            if pre["editable"].as_bool() != Some(true) {
                return Err("that element cannot be typed into".into());
            }
            if !is_allowed_sensitive(&pre, approved, approved_kind) {
                return Ok(needs_approval(&pre));
            }
            menu_closed()?;
            call_cdp(view, "Input.insertText", json!({ "text": text }).to_string(), CDP_TIMEOUT)?;
            Ok(json!({ "ok": true, "action": action, "typed": text.chars().count() }))
        }
        AgentStep::PressKey { key: k, grant } => {
            let _ = call_cdp(view, "Emulation.setFocusEmulationEnabled", r#"{"enabled":true}"#.into(), CDP_TIMEOUT);
            if let Some(mode) = activating_key(&k) {
                if let Some(ask) = submit_gate(mode, None, &grant)? {
                    return Ok(ask);
                }
            }
            menu_closed()?;
            let mut down = json!({
                "type": if k.text.is_some() { "keyDown" } else { "rawKeyDown" },
                "key": k.key, "code": k.code, "windowsVirtualKeyCode": k.vk, "nativeVirtualKeyCode": k.vk,
            });
            if let Some(t) = k.text {
                down["text"] = json!(t);
                down["unmodifiedText"] = json!(t);
            }
            call_cdp(view, "Input.dispatchKeyEvent", down.to_string(), CDP_TIMEOUT)?;
            let up = json!({ "type": "keyUp", "key": k.key, "code": k.code, "windowsVirtualKeyCode": k.vk, "nativeVirtualKeyCode": k.vk });
            call_cdp(view, "Input.dispatchKeyEvent", up.to_string(), CDP_TIMEOUT)?;
            Ok(json!({ "ok": true, "action": action, "key": k.code }))
        }
        AgentStep::Scroll { dx, dy } => {
            let js = format!("(function(){{window.scrollBy({dx:?},{dy:?});return {{x:window.scrollX,y:window.scrollY}};}})()");
            let pos = agent_eval(view, &js, None, CDP_TIMEOUT)?;
            Ok(json!({ "ok": true, "action": action, "scrollX": pos["x"], "scrollY": pos["y"] }))
        }
        AgentStep::Wait { ms, sel } => {
            let limit = Duration::from_millis(ms);
            let Some(sel) = sel else {
                std::thread::sleep(limit);
                return Ok(json!({ "ok": true, "action": action, "waitedMs": ms }));
            };
            let js = format!("!!document.querySelector({})", js_str(&sel));
            let t = Instant::now();
            loop {
                let found = agent_eval(view, &js, None, CDP_TIMEOUT)?.as_bool() == Some(true);
                if found || t.elapsed() >= limit {
                    return Ok(json!({ "ok": true, "action": action, "found": found }));
                }
                std::thread::sleep(Duration::from_millis(100).min(limit.saturating_sub(t.elapsed())));
            }
        }
        AgentStep::Snapshot => {
            let mut snap = snapshot_blocking(view, shot)?;
            snap["ok"] = json!(true);
            snap["action"] = json!(action);
            Ok(snap)
        }
        AgentStep::Navigate(_) => Err("unsupported agent browser action".into()),
    }
}

// ==== Agent commands ====
/// Read-only summary of a tab's page for an agent (text, links, interactive elements with stable refs) plus a
/// best-effort JPEG. Private tabs are refused.
#[tauri::command]
pub async fn browser_native_snapshot(webview: Webview, tab_id: String, screenshot: Option<bool>) -> Result<Value, String> {
    only_host(&webview)?;
    let app = webview.app_handle().clone();
    let id = validate_tab_id(Some(&tab_id))?;
    agent_tab_check(&app, &id)?;
    let view = page(&app, Some(&id))?;
    #[cfg(windows)]
    {
        let shot = screenshot != Some(false);
        tauri::async_runtime::spawn_blocking(move || snapshot_blocking(&view, shot))
            .await
            .map_err(|e| format!("built-in browser: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (view, screenshot);
        Err("agent browsing requires Windows WebView2".into())
    }
}

/// One allowlisted agent action in an `agent-` tab: real CDP input, sensitive clicks / typing gated on approval.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn browser_native_agent_action(
    webview: Webview,
    tab_id: String,
    action: String,
    selector: Option<String>,
    text: Option<String>,
    key: Option<String>,
    dx: Option<f64>,
    dy: Option<f64>,
    ms: Option<f64>,
    url: Option<String>,
    approved_sensitive: Option<bool>,
    approved_sensitive_kind: Option<String>,
    expected_origin: Option<String>,
    screenshot: Option<bool>,
) -> Result<Value, String> {
    only_host(&webview)?;
    let app = webview.app_handle().clone();
    let id = validate_agent_tab_id(&tab_id)?;
    let action = parse_agent_action(&action)?;
    agent_tab_check(&app, &id)?;
    let port = own_port(&app)?;
    let args = AgentArgs {
        selector: selector.as_deref(),
        text: text.as_deref(),
        key: key.as_deref(),
        dx,
        dy,
        ms,
        url: url.as_deref(),
        approved_sensitive: approved_sensitive == Some(true),
        approved_sensitive_kind: approved_sensitive_kind.as_deref(),
    };
    let step = agent_step(action, &args, port)?;
    let view = match step {
        AgentStep::Navigate(_) => None,
        _ => Some(page(&app, Some(&id)).map_err(|_| AGENT_NO_PAGE.to_string())?),
    };
    #[cfg(windows)]
    {
        let shot = screenshot != Some(false);
        tauri::async_runtime::spawn_blocking(move || match (step, view) {
            (AgentStep::Navigate(url), _) => agent_navigate(&app, &id, url, port),
            (step, Some(view)) => {
                if !matches!(step, AgentStep::Wait { .. }) {
                    if let Some(moved) = agent_origin_gate(&view, expected_origin.as_deref(), action)? {
                        return Ok(moved);
                    }
                }
                agent_run_step(&app, &id, &view, action, step, shot)
            }
            (_, None) => Err(AGENT_NO_PAGE.to_string()),
        })
        .await
        .map_err(|e| format!("built-in browser: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = (step, view, expected_origin, screenshot);
        Err("agent browsing requires Windows WebView2".into())
    }
}

#[tauri::command]
pub fn browser_native_close(webview: Webview) -> Result<(), String> {
    only_host(&webview)?;
    close_page(webview.app_handle());
    Ok(())
}

// ==== Unit tests ====

#[cfg(test)]
mod tests {
    use super::*;

    const PORT: u16 = 4789;

    #[test]
    fn url_guard_allows_web_pages_and_local_dev_servers() {
        for ok in [
            "https://www.google.com/search?q=youtube",
            "http://example.com",
            "https://accounts.google.com/o/oauth2/v2/auth?x=1",
            "about:blank",
            "  https://example.com/  ",
            "http://localhost:3000",
            "http://127.0.0.1:5173/app",
            "http://[::1]:8080/",
            "https://example.com:4789/", // the same port on somebody else's host is fine
        ] {
            assert!(validate_native_browser_url(ok, PORT).is_ok(), "{ok}");
        }
    }

    #[test]
    fn url_guard_rejects_every_other_scheme() {
        for bad in [
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            " javascript:alert(1)",
            "data:text/html,<b>x</b>",
            "blob:https://example.com/1",
            "chrome://settings",
            "edge://settings",
            "tauri://localhost/index.html",
            "ipc://localhost/win_close",
            "view-source:https://example.com",
            "about:config",
            "about:blank#x",
            "ftp://example.com/",
            "ms-settings:privacy",
            "",
            "   ",
            "youtube",
            "java\nscript:alert(1)",
            "https://user:pw@example.com/",
            "https://127.0.0.1@example.com/",
        ] {
            assert!(validate_native_browser_url(bad, PORT).is_err(), "{bad:?} must be refused");
        }
        assert!(validate_native_browser_url(&format!("https://example.com/{}", "a".repeat(URL_MAX)), PORT).is_err(), "too long");
    }

    #[test]
    fn url_guard_never_opens_our_own_server() {
        for bad in [
            "http://127.0.0.1:4789/",
            "http://localhost:4789/#token=x",
            "http://LOCALHOST:4789",
            "http://localhost.:4789/",
            "http://app.localhost:4789/",
            "http://[::1]:4789/",
            "http://[::]:4789/",
            "http://[::ffff:127.0.0.1]:4789/",
            "http://0.0.0.0:4789/",
            "http://127.1:4789/",
            "http://127.9.9.9:4789/",
            "http://2130706433:4789/", // 127.0.0.1 as one number
            "http://0x7f.1:4789/",
            "https://127.0.0.1:4789/",
        ] {
            assert!(validate_native_browser_url(bad, PORT).is_err(), "{bad} must be refused");
        }
        assert!(validate_native_browser_url("http://localhost/", 80).is_err(), "default port counts too");
        assert!(validate_native_browser_url("http://localhost:4789/", 50123).is_ok(), "only the port in use is ours");
    }

    #[test]
    fn subresource_guard_blocks_only_loopback_hmd_port() {
        for blocked in [
            "http://127.0.0.1:4789/api/state",
            "http://localhost:4789/api/events",
            "http://sub.localhost:4789/api/run",
            "http://[::1]:4789/api/health",
            "ws://127.0.0.1:4789/ws",
            "https://127.0.0.1:4789/api/state",
            "http://0.0.0.0:4789/x",
        ] {
            assert!(is_blocked_subresource_url(blocked, PORT), "{blocked} must be blocked");
        }
        for allowed in [
            "http://localhost:3000/api/items",
            "http://127.0.0.1:5173/main.js",
            "http://[::1]:8080/style.css",
            "https://example.com:4789/asset.png",
            "data:image/png;base64,AA==",
            "blob:https://example.com/123",
        ] {
            assert!(!is_blocked_subresource_url(allowed, PORT), "{allowed} must be allowed");
        }
    }

    #[test]
    fn popups_keep_sign_in_working_and_never_open_unsafe_pages() {
        let new_tab = |u: &str| Popup::NewTab(u.parse().unwrap());
        let def = PopupPolicyMode::SigninOnly;
        assert_eq!(popup_policy("https://accounts.google.com/o/oauth2/auth", false, PORT, def), Popup::Window);
        assert_eq!(popup_policy(concat!("https://github.com", "/login/oauth/authorize?client_id=1"), false, PORT, def), Popup::Window);
        assert_eq!(popup_policy("about:blank", false, PORT, def), Popup::Window);
        assert_eq!(popup_policy("https://pay.example.com/checkout", true, PORT, def), Popup::Window);
        assert_eq!(popup_policy("https://example.com/docs", false, PORT, def), new_tab("https://example.com/docs"));
        assert_eq!(popup_policy("https://github.com/your-org/app", false, PORT, def), new_tab("https://github.com/your-org/app"));
        for bad in ["javascript:alert(1)", "file:///C:/x", "data:text/html,x", "http://127.0.0.1:4789/", "http://localhost:4789/oauth/x"] {
            assert_eq!(popup_policy(bad, true, PORT, def), Popup::Deny, "{bad}");
        }
        // PopupPolicyMode::Block denies sized non-signin popups & blank popups while still allowing explicit OAuth sign-in
        assert_eq!(popup_policy("https://ads.example.com/pop", true, PORT, PopupPolicyMode::Block), Popup::Deny);
        assert_eq!(popup_policy("about:blank", false, PORT, PopupPolicyMode::Block), Popup::Deny);
        assert_eq!(popup_policy("https://accounts.google.com/o/oauth2/auth", true, PORT, PopupPolicyMode::Block), Popup::Window);
    }

    #[test]
    fn download_progress_events_are_throttled() {
        let t0 = Instant::now();
        assert!(download_progress_due(None, t0), "the first progress tick always goes out");
        assert!(!download_progress_due(Some(t0), t0 + Duration::from_millis(DOWNLOAD_PROGRESS_MIN_INTERVAL_MS - 1)));
        assert!(download_progress_due(Some(t0), t0 + Duration::from_millis(DOWNLOAD_PROGRESS_MIN_INTERVAL_MS)));
        assert!(!download_progress_due(Some(t0 + Duration::from_millis(5)), t0), "a clock step back never floods");
    }

    #[test]
    fn download_blocklist_and_filename_sanitization() {
        for bad in [
            "setup.exe", "SETUP.EXE", "installer.msi", "run.bat", "script.cmd", "hack.ps1", "macro.vbs",
            "payload.js", "drop.hta", "link.lnk", "screen.scr", "old.pif", "tool.com", "panel.cpl",
            "keys.reg", "app.jar", "sheet.xlsm", "doc.docm", "disc.iso", "raw.img", "vm.vhd", "vm.vhdx",
            "pkg.appinstaller", "web.jnlp", "sneaky.exe.  ",
        ] {
            assert!(is_dangerous_download(bad), "{bad} must be flagged dangerous");
        }
        for safe in ["report.pdf", "photo.png", "archive.zip", "notes.txt", "data.json", "movie.mp4"] {
            assert!(!is_dangerous_download(safe), "{safe} must be safe");
        }
        assert_eq!(sanitize_download_filename(r"C:\Temp\folder\my report.pdf"), "my report.pdf");
        assert_eq!(sanitize_download_filename("../../evil:name*?.txt"), "evilname.txt");
        assert_eq!(sanitize_download_filename("..."), "download");
    }

    #[test]
    fn tracking_prevention_and_popup_policy_parsers() {
        assert_eq!(parse_tracking_level("none"), Some(TrackingLevel::None));
        assert_eq!(parse_tracking_level("BASIC"), Some(TrackingLevel::Basic));
        assert_eq!(parse_tracking_level("Balanced"), Some(TrackingLevel::Balanced));
        assert_eq!(parse_tracking_level("strict"), Some(TrackingLevel::Strict));
        assert_eq!(parse_tracking_level("invalid"), None);
        assert_eq!(parse_popup_mode("signin_only"), Some(PopupPolicyMode::SigninOnly));
        assert_eq!(parse_popup_mode("allow"), Some(PopupPolicyMode::Allow));
        assert_eq!(parse_popup_mode("block"), Some(PopupPolicyMode::Block));
        assert_eq!(parse_popup_mode("evil"), None);
    }

    #[test]
    fn tab_ids_are_strict_and_never_reach_another_webview() {
        assert_eq!(validate_tab_id(None).unwrap(), "default");
        for ok in ["a", "t1-x_9", "default", &"z".repeat(TAB_ID_MAX)] {
            assert_eq!(tab_label(ok).unwrap(), format!("browser-tab-{ok}"));
        }
        for bad in ["", "A", "a b", "a/b", "../main", "a*", "a:b", "\u{e9}", "a\n", &"z".repeat(TAB_ID_MAX + 1)] {
            assert!(validate_tab_id(Some(bad)).is_err() && tab_label(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn live_tabs_are_capped() {
        let mut tabs = Vec::new();
        for i in 0..MAX_LIVE_TABS {
            assert_eq!(reserve(&mut tabs, &format!("t{i}")), Ok(true));
        }
        assert_eq!(reserve(&mut tabs, "t3"), Ok(false), "a tab that is already open is never refused");
        assert!(reserve(&mut tabs, "one-more").is_err());
        assert_eq!(tabs.len(), MAX_LIVE_TABS);
    }

    #[test]
    fn browser_shortcuts_match_exactly() {
        let k = |ch: char| ch as u32;
        for (vk, ctrl, shift, alt, want, combo) in [
            (k('T'), true, false, false, "new_tab", "Ctrl+T"),
            (k('W'), true, false, false, "close_tab", "Ctrl+W"),
            (k('T'), true, true, false, "reopen_tab", "Ctrl+Shift+T"),
            (k('N'), true, true, false, "new_private_tab", "Ctrl+Shift+N"),
            (k('L'), true, false, false, "focus_url", "Ctrl+L"),
            (k('R'), true, false, false, "reload", "Ctrl+R"),
            (k('H'), true, false, false, "history", "Ctrl+H"),
            (k('D'), true, false, false, "bookmark", "Ctrl+D"),
            (k('J'), true, false, false, "downloads", "Ctrl+J"),
            (k('P'), true, false, false, "print", "Ctrl+P"),
            (k('S'), true, false, false, "save_page", "Ctrl+S"),
            (k('U'), true, false, false, "view_source", "Ctrl+U"),
            (k('F'), true, false, false, "find", "Ctrl+F"),
            (0x74, false, false, false, "reload", "F5"),
            (0x25, false, false, true, "back", "Alt+Left"),
            (0x27, false, false, true, "forward", "Alt+Right"),
            (0x21, true, false, false, "prev_tab", "Ctrl+PageUp"),
            (0x22, true, false, false, "next_tab", "Ctrl+PageDown"),
            (0x7B, false, false, false, "devtools", "F12"),
            (0x69, true, false, false, "tab_9", "Ctrl+9"),
        ] {
            assert_eq!(chrome_shortcut(vk, ctrl, shift, alt), Some((want, combo.to_string())), "{combo}");
        }
        for n in 1..=9u32 {
            assert_eq!(chrome_shortcut_action(0x30 + n, true, false, false), Some(format!("tab_{n}").as_str()));
        }
    }

    #[test]
    fn hivemind_shortcuts_and_typing_are_left_alone() {
        let k = |ch: char| ch as u32;
        for (vk, ctrl, shift, alt, name) in [
            (0x09, true, false, false, "Ctrl+Tab"),
            (0x09, true, true, false, "Ctrl+Shift+Tab"),
            (k('K'), true, false, false, "Ctrl+K"),
            (k('L'), false, false, true, "Alt+L"),
            (0xBC, true, false, false, "Ctrl+,"),
            (k('L'), true, true, true, "Ctrl+Alt+Shift+L"),
            (k('W'), true, true, false, "Ctrl+Shift+W"),
            (k('T'), true, false, true, "Ctrl+Alt+T"),
            (k('T'), false, false, false, "T"),
            (k('0'), true, false, false, "Ctrl+0"),
            (k('C'), true, false, false, "Ctrl+C"),
            (0x25, false, false, false, "Left"),
            (0x25, true, false, true, "Ctrl+Alt+Left"),
            (0x73, false, false, true, "Alt+F4"),
            (0x74, true, false, false, "Ctrl+F5"),
        ] {
            assert_eq!(chrome_shortcut_action(vk, ctrl, shift, alt), None, "{name}");
        }
        for n in 1..=9u32 {
            assert_eq!(chrome_shortcut_action(0x30 + n, true, false, true), None, "Ctrl+Alt+{n}");
        }
    }

    #[test]
    fn site_icons_pass_the_same_gate_as_pages() {
        assert_eq!(favicon_url("https://example.com/favicon.ico", PORT).as_deref(), Some("https://example.com/favicon.ico"));
        for bad in ["", "about:blank", "data:image/png;base64,AA==", "file:///C:/x.ico", "http://127.0.0.1:4789/api/state"] {
            assert_eq!(favicon_url(bad, PORT), None, "{bad}");
        }
    }

    #[test]
    fn only_an_explicit_exit_ends_monitor_fullscreen() {
        // a plain hide (menu, notice, reflow) in fullscreen: the video stays, and the hide applies once it is over
        assert!(!hide_ends_fullscreen(false, None) && !hide_ends_fullscreen(false, Some(false)));
        assert!(page_on_screen(false, false, true) && page_on_screen(false, true, true));
        assert!(!page_on_screen(false, false, false));
        // a dialog or a hidden panel says so; showing the page never ends fullscreen
        assert!(hide_ends_fullscreen(false, Some(true)));
        assert!(!hide_ends_fullscreen(true, Some(true)) && !hide_ends_fullscreen(true, None));
        // docked as before: shown when wanted and there is room
        assert!(page_on_screen(true, false, false) && !page_on_screen(true, true, false));
        // a background (agent) tab never takes the monitor
        assert!(may_fill_monitor(Some("t1"), "t1") && !may_fill_monitor(Some("t1"), "agent-1") && !may_fill_monitor(None, "t1"));
    }

    #[test]
    fn bounds_and_zoom_are_clamped() {
        let p = |x, y, w, h, tiny| Place { x, y, w, h, tiny };
        assert_eq!(clean_bounds(10.5, 20.0, 800.0, 600.0), p(10.5, 20.0, 800.0, 600.0, false));
        assert_eq!(clean_bounds(0.0, 0.0, 0.0, -5.0), p(0.0, 0.0, 1.0, 1.0, true));
        assert_eq!(clean_bounds(f64::NAN, f64::INFINITY, f64::NAN, 400.0), p(0.0, 0.0, 1.0, 400.0, true));
        assert!(clean_bounds(0.0, 0.0, 9.9, 400.0).tiny && !clean_bounds(0.0, 0.0, 10.0, 10.0).tiny);
        assert_eq!([0.1, 0.25, 1.25, 5.0, 9.0, f64::NAN].map(clean_zoom), [0.25, 0.25, 1.25, 5.0, 5.0, 1.0]);
        assert_eq!(step_lens_scale(1.0, "hmd_lens:in"), Some(1.15));
        assert_eq!(step_lens_scale(1.0, "hmd_lens:out"), Some(1.0));
        assert_eq!(step_lens_scale(2.95, "hmd_lens:in"), Some(3.0));
        assert_eq!(step_lens_scale(2.2, "hmd_lens:reset"), Some(1.0));
        assert_eq!(step_lens_scale(1.5, "evil"), None);
    }

    #[test]
    fn lens_zoom_bind_is_left_alt_wheel() {
        // v1.3.31: Left Alt+Wheel zooms; Shift+Wheel is sideways scroll again; Ctrl+Shift+0 still resets.
        // args: (cmd, ctrl, shift, left_alt, right_alt)
        assert!(lens_keys_held("hmd_lens:in", false, false, true, false));
        assert!(lens_keys_held("hmd_lens:out", false, false, true, false));
        assert!(!lens_keys_held("hmd_lens:in", false, false, false, true), "Right Alt+Wheel never zooms");
        assert!(!lens_keys_held("hmd_lens:in", true, false, true, true), "AltGr (LCtrl+RAlt) never zooms");
        assert!(!lens_keys_held("hmd_lens:in", false, false, true, true), "both Alts held: not the bind");
        assert!(!lens_keys_held("hmd_lens:in", false, true, false, false), "Shift+Wheel is sideways scroll");
        assert!(!lens_keys_held("hmd_lens:in", false, true, true, false), "Shift+Left Alt+Wheel is not the bind");
        assert!(!lens_keys_held("hmd_lens:in", true, false, true, false), "Ctrl+Left Alt+Wheel is not the bind");
        assert!(!lens_keys_held("hmd_lens:out", true, true, false, false), "Ctrl+Shift+Wheel is not lens zoom");
        assert!(!lens_keys_held("hmd_lens:out", false, false, false, false), "a page can never zoom with no key held");
        assert!(lens_keys_held("hmd_lens:reset", true, true, false, false));
        assert!(!lens_keys_held("hmd_lens:reset", false, true, false, false));
        assert!(!lens_keys_held("hmd_lens:reset", false, false, true, false));
        assert!(!lens_keys_held("evil", true, true, true, true));
        let js = BROWSER_UX_INIT_JS;
        assert!(js.contains("if (!rAlt && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.deltaY) {"));
        assert!(js.contains("if (lAlt) { e.preventDefault(); e.stopPropagation(); altZoomed = true; }"));
        assert!(js.contains("window.__hmdSetLAlt = (v) => { lAlt = !!v; if (!lAlt) altZoomed = false; };"));
        assert!(js.contains("if (e.code === 'AltLeft') { if (!e.repeat) { altZoomed = false; post('hmd_alt_left:1'); } lAlt = true; }"));
        assert!(js.contains("lAlt = false; post('hmd_alt_left:0'); if (altZoomed) e.preventDefault(); altZoomed = false;"));
        assert!(js.contains("window.addEventListener('blur', altClear);"));
        assert!(js.contains("document.addEventListener('visibilitychange'"));
        assert!(!js.contains("e.shiftKey && !e.ctrlKey && !e.altKey"), "Shift+Wheel must not be intercepted");
        assert!(!js.contains("e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && e.deltaY"));
    }

    #[test]
    fn base64_matches_the_rfc_vectors() {
        for (raw, enc) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foob", "Zm9vYg=="), ("fooba", "Zm9vYmE="), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(raw.as_bytes()), enc);
        }
        assert_eq!(base64(&[0xff, 0xfe, 0xfd]), "//79");
    }

    #[test]
    fn page_memory_messages_are_strictly_validated() {
        assert!(BROWSER_UX_INIT_JS.contains("window.__hmdPageState"));
        assert!(BROWSER_UX_INIT_JS.contains("hmd_page_state:"));
        let ok = parse_page_msg(
            r#"hmd_page_state:{"doc":"abc123","url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30","t":512.4,"d":900,"ended":false,"sx":0,"sy":1200.6,"mid":"dQw4w9WgXcQ","evil":"<script>"}"#,
        )
        .expect("valid report");
        assert_eq!(ok["kind"], "page_state");
        assert_eq!(ok["t"], 512.4);
        assert_eq!(ok["sy"], 1201.0);
        assert_eq!(ok["mid"], "dQw4w9WgXcQ");
        assert!(ok.get("evil").is_none(), "unknown fields never pass");
        let held = parse_page_msg(r#"hmd_page_state:{"doc":"abc","url":"https://a.example/","t":null,"sx":null,"sy":null}"#).unwrap();
        assert!(held["t"].is_null() && held["sx"].is_null(), "unknown values stay unknown (the host keeps the saved ones)");
        let junk = parse_page_msg(r#"hmd_page_state:{"doc":"abc","url":"https://a.example/","t":-5,"sx":1e99,"mid":"<img>"}"#).unwrap();
        assert!(junk["t"].is_null() && junk["sx"].is_null());
        assert_eq!(junk["mid"], "");
        let hello = parse_page_msg(r#"hmd_page_hello:{"doc":"k9","url":"https://example.com/a?b=1"}"#).unwrap();
        assert_eq!(hello, json!({ "kind": "page_hello", "doc": "k9", "url": "https://example.com/a?b=1" }));
        for bad in [
            r#"hmd_page_hello:{"doc":"k9","url":"file:///C:/x"}"#,
            r#"hmd_page_hello:{"doc":"k9","url":"javascript:alert(1)"}"#,
            r#"hmd_page_hello:{"doc":"a b","url":"https://example.com/"}"#,
            r#"hmd_page_hello:{"url":"https://example.com/"}"#,
            "hmd_page_hello:not json",
            "hmd_page_other:{}",
        ] {
            assert_eq!(parse_page_msg(bad), None, "{bad}");
        }
        let long = format!(r#"hmd_page_hello:{{"doc":"k","url":"https://e.com/{}"}}"#, "a".repeat(PAGE_MSG_MAX));
        assert_eq!(parse_page_msg(&long), None, "oversized messages are dropped");
    }

    #[test]
    fn page_memory_restore_only_passes_clean_numbers() {
        let js = page_restore_js(r#"{"doc":"abc","t":512.5,"sx":0,"sy":900.4,"x":"</script>"}"#).unwrap();
        assert!(js.contains(r#"restore({"doc":"abc","sx":0.0,"sy":900.0,"t":512.5})"#), "{js}");
        assert!(!js.contains("</script>"));
        assert_eq!(page_restore_js(r#"{"doc":"a');alert(1);//","t":5}"#), None);
        assert_eq!(page_restore_js("nope"), None);
        let neg = page_restore_js(r#"{"doc":"abc","t":-1,"sy":"9"}"#).unwrap();
        assert!(neg.contains(r#""t":0.0"#) && neg.contains(r#""sy":0.0"#));
    }

    #[test]
    fn page_dock_init_is_embedded_and_enabled_by_default() {
        assert!(BROWSER_UX_INIT_JS.contains("window.__hmdPageDock"));
        assert!(BROWSER_UX_INIT_JS.contains("window.__hmdOverlayMenu"));
        assert!(BROWSER_UX_INIT_JS.contains("window !== window.top"));
        assert!(BROWSER_UX_INIT_JS.contains("attachShadow"));
        assert!(BROWSER_UX_INIT_JS.contains("__hmd_page_dock_v1"));
        assert!(BROWSER_UX_INIT_JS.contains("hmd_pane_middle:Ctrl+MiddleClick"));
        assert!(NativeBrowser::default().page_bar_docking.load(Ordering::SeqCst));
    }

    #[test]
    fn overlay_menu_nonce_blocks_forgeries_and_replays() {
        let mut active = Some(("t1".to_string(), "deadbeef".to_string()));
        assert_eq!(verify_menu_msg(&mut active, "t1", "hmd_menu_pick:wrong:0:0"), None);
        assert_eq!(verify_menu_msg(&mut active, "t2", "hmd_menu_pick:deadbeef:0:0"), None);
        assert_eq!(verify_menu_msg(&mut active, "t1", "hmd_menu_hover:wrong:0:2"), None);
        assert!(active.is_some(), "failed attempts must not clear active nonce");
        assert_eq!(
            verify_menu_msg(&mut active, "t1", "hmd_menu_hover:deadbeef:0:2"),
            Some(MenuWebMsg::Hover { level: 0, index: 2 })
        );
        assert!(active.is_some(), "hover verifies without consuming nonce");
        assert_eq!(
            verify_menu_msg(&mut active, "t1", "hmd_menu_pick:deadbeef:1:3"),
            Some(MenuWebMsg::Pick { level: 1, index: 3 })
        );
        assert!(active.is_none(), "valid pick consumes nonce immediately");
        assert_eq!(verify_menu_msg(&mut active, "t1", "hmd_menu_pick:deadbeef:1:3"), None, "replay rejected");
        let mut active2 = Some(("t1".to_string(), "cafebabe".to_string()));
        assert_eq!(verify_menu_msg(&mut active2, "t1", "hmd_menu_close:cafebabe"), Some(MenuWebMsg::Close));
        assert!(active2.is_none());
    }

    #[test]
    fn google_profile_msg_requires_trusted_google_host_and_avatar() {
        let ok_msg = r#"hmd_google_profile:{"signedIn":true,"name":"Alex","email":"alex@example.com","avatarUrl":"https://lh3.googleusercontent.com/a/xyz=s64"}"#;
        let parsed = parse_google_profile_msg(ok_msg, "https://www.youtube.com/watch?v=abc").unwrap();
        assert_eq!(parsed["kind"], "google_profile");
        assert_eq!(parsed["signedIn"], true);
        assert_eq!(parsed["email"], "alex@example.com");
        // Untrusted source page rejected
        assert_eq!(parse_google_profile_msg(ok_msg, "https://evil.example/"), None);
        // Untrusted avatar host rejected
        let bad_av = r#"hmd_google_profile:{"signedIn":true,"name":"Alex","email":"a@example.com","avatarUrl":"https://evil.example/x.png"}"#;
        assert_eq!(parse_google_profile_msg(bad_av, "https://www.google.com/"), None);
        // Signed-out update accepted from Google
        let out = parse_google_profile_msg(r#"hmd_google_profile:{"signedIn":false}"#, "https://accounts.google.com/Logout").unwrap();
        assert_eq!(out["signedIn"], false);
    }

    #[test]
    fn autofill_js_escapes_credentials_and_rejects_empty() {
        assert_eq!(autofill_js(r#"{"username":"","password":""}"#), None);
        let js = autofill_js(r#"{"username":"a@b.com","password":"p\"'\\</script>"}"#).unwrap();
        assert!(js.contains("HTMLInputElement.prototype"));
        assert!(!js.contains("p\"'\\</script>"), "password must stay JSON-escaped");
    }

    #[test]
    fn agent_actions_are_strictly_allowlisted() {
        for ok in AGENT_ACTIONS {
            assert_eq!(parse_agent_action(ok), Ok(*ok));
        }
        assert_eq!(parse_agent_action("  Navigate "), Ok("navigate"));
        for bad in ["eval", "download", "", "CLICK; drop", "exec", "evaluate", "press-key", "screenshot", "click\0"] {
            assert!(parse_agent_action(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn agent_keys_are_strictly_allowlisted() {
        for (name, vk) in [("Enter", 13), ("Escape", 27), ("Tab", 9), ("Backspace", 8), ("ArrowDown", 40), ("ArrowUp", 38), ("Space", 32)] {
            let k = agent_key(name).unwrap_or_else(|| panic!("{name} must be allowed"));
            assert_eq!(k.vk, vk, "{name}");
        }
        assert_eq!(agent_key("Enter").and_then(|k| k.text), Some("\r"));
        assert_eq!(agent_key("Space").and_then(|k| k.text), Some(" "));
        assert_eq!(agent_key("Escape").and_then(|k| k.text), None);
        for bad in ["F12", "Control", "a", "Delete", "", "enter", "Meta", "Alt", "F5", "Control+W"] {
            assert_eq!(agent_key(bad), None, "{bad}");
        }
    }

    #[test]
    fn agent_selectors_are_escaped_and_validated() {
        let nasty = "a[title=\"x\\\"y\"] </script>\n<b>";
        let lit = js_str(nasty);
        assert!(lit.starts_with('"') && lit.ends_with('"'));
        assert!(!lit.contains('\n'), "newline must be escaped");
        assert_eq!(serde_json::from_str::<String>(&lit).unwrap(), nasty, "round-trips");
        // embedded into the real preflight script it stays one JSON string literal, never raw source
        #[cfg(windows)]
        {
            let js = agent_preflight_js(nasty, true, false, None);
            assert!(js.contains(&format!("document.querySelector({lit})")));
            // v2.4.4 (BRW-04): purchase wording (including Check-out / Payment) outranks a download link, and kind-bound approval prevents cross-kind bypass
            assert!(js.contains("if(kind!=='password'&&/\\b(buy|check[\\s-]*out|purchase|pay|payment"), "purchase must override download");
            assert!(js.contains("(!''||''===kind)"), "kind-bound approval check");
            assert!(!js.contains("</script>\n"), "raw selector text never reaches the script");
        }
        assert_eq!(agent_selector("17").unwrap(), "[data-hmd-ref=\"17\"]");
        assert_eq!(agent_selector("  42 ").unwrap(), "[data-hmd-ref=\"42\"]");
        assert_eq!(agent_selector("#login > button.primary").unwrap(), "#login > button.primary");
        assert!(agent_selector("").is_err());
        assert!(agent_selector("   ").is_err());
        assert!(agent_selector("a\u{0}b").is_err());
        assert!(agent_selector("a\u{1b}b").is_err());
        assert!(agent_selector("a\u{7f}b").is_err());
        assert!(agent_selector("div\tspan").is_err());
        assert!(agent_selector(&"a".repeat(513)).is_err());
        assert!(agent_selector(&"a".repeat(512)).is_ok());
    }

    #[test]
    fn activating_keys_and_line_breaks_are_gated() {
        for (name, mode) in [("Enter", Some("enter")), ("Space", Some("space")), ("Tab", None), ("Escape", None), ("Backspace", None), ("ArrowDown", None)] {
            assert_eq!(activating_key(&agent_key(name).unwrap()), mode, "{name}");
        }
        assert_eq!(activating_key(&AgentKey { key: "Enter", code: "NumpadEnter", vk: 13, text: Some("\r") }), Some("enter"));
        assert!(has_line_break("a\nb") && has_line_break("a\r") && !has_line_break("a b\t"));
        let args = AgentArgs { key: Some("Enter"), approved_sensitive: true, approved_sensitive_kind: Some("purchase"), url: Some("https://a.example/"), ..AgentArgs::default() };
        let AgentStep::PressKey { key, grant } = agent_step("press_key", &args, PORT).unwrap() else { panic!("press_key") };
        assert_eq!(key.code, "Enter");
        assert_eq!(grant, AgentGrant { approved: true, kind: Some("purchase".into()), page_url: Some("https://a.example/".into()) });
        let junk = AgentArgs { approved_sensitive_kind: Some("everything"), ..args };
        let AgentStep::PressKey { grant, .. } = agent_step("press_key", &junk, PORT).unwrap() else { panic!("press_key") };
        assert_eq!(grant.kind, None, "an unknown kind approves nothing");
    }

    #[test]
    fn key_approvals_are_bound_to_kind_target_and_page() {
        let ask = |kind: &str, target: &str| AgentApproval { kind: kind.into(), target: target.into() };
        let grant = |kind: Option<&str>, url: Option<&str>| AgentGrant { approved: true, kind: kind.map(Into::into), page_url: url.map(Into::into) };
        let (pay, page) = (ask("purchase", "load1/pay"), "https://shop.example/cart?x=1#top");
        assert!(grant_covers(&ask("", "t"), page, &AgentGrant::default(), None), "nothing sensitive needs no approval");
        assert!(!grant_covers(&pay, page, &AgentGrant::default(), Some(&pay)), "not approved");
        assert!(grant_covers(&pay, page, &grant(Some("purchase"), None), Some(&pay)));
        assert!(!grant_covers(&pay, page, &grant(Some("purchase"), None), None), "we never asked");
        assert!(!grant_covers(&pay, page, &grant(Some("purchase"), None), Some(&ask("purchase", "load2/pay"))), "reloaded or moved focus");
        for kind in [None, Some("download"), Some("password")] {
            assert!(!grant_covers(&pay, page, &grant(kind, None), Some(&pay)), "{kind:?}");
        }
        // the server asked first: bound to the page the user saw
        assert!(grant_covers(&pay, page, &grant(Some("purchase"), Some("https://shop.example/cart?x=1")), None));
        for url in ["https://shop.example/cart?x=2", "https://evil.example/cart?x=1", "", "nonsense"] {
            assert!(!grant_covers(&pay, page, &grant(Some("purchase"), Some(url)), Some(&pay)), "{url:?}");
        }
    }

    #[test]
    fn submit_check_script_embeds_only_json_literals() {
        assert!(agent_submit_js("enter", None).ends_with(r#"("enter",null)"#));
        let nasty = "a[title=\"__MODE__ __SEL__\"]\n</script>";
        assert!(agent_submit_js("newline", Some(nasty)).ends_with(&format!("(\"newline\",{})", js_str(nasty))));
    }

    #[test]
    fn agent_input_is_blocked_only_while_a_menu_is_open_in_that_tab() {
        let mut slot = Some(("agent-1".to_string(), "deadbeef".to_string()));
        assert!(menu_open_in(&slot, "agent-1"));
        assert!(!menu_open_in(&slot, "agent-2"));
        assert!(verify_menu_msg(&mut slot, "agent-1", "hmd_menu_close:deadbeef").is_some());
        assert!(!menu_open_in(&slot, "agent-1"));
    }

    #[test]
    fn browsing_data_is_only_cleared_through_regular_browser_tabs() {
        let labels = ["main", "splash", "popout-browser", "browser-popup-1", "browser-tab-t2", "browser-tab-priv", "browser-tab-agent-1"];
        let private = HashSet::from(["priv".to_string()]);
        assert_eq!(clearable_tab_labels(labels.map(String::from).to_vec(), &private), ["browser-tab-agent-1", "browser-tab-t2"]);
        assert!(clearable_tab_labels(vec!["main".into(), "browser-tab-priv".into()], &private).is_empty());
        assert_eq!(CLEAR_DATA_TIMEOUT, Duration::from_secs(15));
    }

    #[test]
    fn agent_tab_ids_need_the_agent_prefix() {
        assert_eq!(validate_agent_tab_id("agent-1"), Ok("agent-1".to_string()));
        assert!(validate_agent_tab_id("agent-research_2").is_ok());
        for bad in ["t3", "agent-", "agent-UP", "../x", "", "default", "agent", "xagent-1", "agent-1/../t3", &format!("agent-{}", "a".repeat(40))] {
            assert!(validate_agent_tab_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn private_tabs_are_never_available_to_agents() {
        let mut private = HashSet::new();
        assert!(agent_tab_allowed("agent-1", &private).is_ok());
        private.insert("agent-1".to_string());
        assert_eq!(agent_tab_allowed("agent-1", &private), Err("private tabs are never available to agents".to_string()));
        assert!(agent_tab_allowed("agent-2", &private).is_ok());
    }

    #[test]
    fn agent_scroll_wait_and_text_are_clamped() {
        assert_eq!(clamp_agent_scroll(Some(250.0)), 250.0);
        assert_eq!(clamp_agent_scroll(Some(1e9)), 10_000.0);
        assert_eq!(clamp_agent_scroll(Some(-1e9)), -10_000.0);
        assert_eq!(clamp_agent_scroll(Some(f64::NAN)), 0.0);
        assert_eq!(clamp_agent_scroll(Some(f64::INFINITY)), 0.0);
        assert_eq!(clamp_agent_scroll(None), 0.0);
        assert_eq!(clamp_agent_wait_ms(None), 1000);
        assert_eq!(clamp_agent_wait_ms(Some(f64::NAN)), 1000);
        assert_eq!(clamp_agent_wait_ms(Some(-5.0)), 0);
        assert_eq!(clamp_agent_wait_ms(Some(250.0)), 250);
        assert_eq!(clamp_agent_wait_ms(Some(60_000.0)), 5000);
        assert!(check_agent_text(None).is_err());
        assert!(check_agent_text(Some("")).is_err());
        assert_eq!(check_agent_text(Some("héllo")), Ok("héllo".to_string()));
        assert!(check_agent_text(Some(&"é".repeat(4000))).is_ok());
        assert!(check_agent_text(Some(&"x".repeat(4001))).is_err());
    }

    #[test]
    fn agent_steps_validate_every_argument() {
        let none = AgentArgs::default();
        let nav = |u: &str| agent_step("navigate", &AgentArgs { url: Some(u), ..AgentArgs::default() }, PORT);
        assert!(matches!(nav("https://example.com/"), Ok(AgentStep::Navigate(_))));
        assert!(nav("about:blank").is_err(), "agents never open about:");
        assert!(nav("http://127.0.0.1:4789/api/state").is_err(), "never our own server");
        assert!(nav("javascript:alert(1)").is_err());
        assert!(nav("file:///C:/Windows/win.ini").is_err());
        assert!(agent_step("navigate", &none, PORT).is_err());
        assert!(agent_step("click", &none, PORT).is_err(), "click needs a selector");
        let click = agent_step("click", &AgentArgs { selector: Some("5"), ..AgentArgs::default() }, PORT).unwrap();
        assert_eq!(click, AgentStep::Click { sel: "[data-hmd-ref=\"5\"]".into(), approved: false, approved_kind: None });
        let approved = AgentArgs { selector: Some("#buy"), approved_sensitive: true, approved_sensitive_kind: Some("purchase"), ..AgentArgs::default() };
        assert_eq!(agent_step("click", &approved, PORT).unwrap(), AgentStep::Click { sel: "#buy".into(), approved: true, approved_kind: Some("purchase".into()) });
        assert!(agent_step("type", &AgentArgs { selector: Some("#q"), ..AgentArgs::default() }, PORT).is_err(), "type needs text");
        assert!(agent_step("press_key", &AgentArgs { key: Some("F12"), ..AgentArgs::default() }, PORT).is_err());
        let scroll = agent_step("scroll", &AgentArgs { dy: Some(1e12), ..AgentArgs::default() }, PORT).unwrap();
        assert_eq!(scroll, AgentStep::Scroll { dx: 0.0, dy: 10_000.0 });
        assert_eq!(agent_step("wait", &none, PORT).unwrap(), AgentStep::Wait { ms: 1000, sel: None });
        assert!(agent_step("wait", &AgentArgs { selector: Some("a\u{0}"), ..AgentArgs::default() }, PORT).is_err());
        assert_eq!(agent_step("snapshot", &none, PORT).unwrap(), AgentStep::Snapshot);
        assert!(agent_step("eval", &none, PORT).is_err());
    }

    #[test]
    fn adblock_filters_stay_scoped_capped_and_never_global() {
        let mut many: Vec<String> = (0..400).map(|i| format!("ads{i}.example.com")).collect();
        many.extend(["localhost", "127.0.0.1", "*", "[::1]", "app.localhost", "bad_host!.com", "nodot"].map(String::from));
        many.rotate_right(7);
        let pats = scoped_adblock_patterns(&many);
        assert!(!pats.is_empty() && pats.len() <= ADBLOCK_MAX_SCOPED_PATTERNS);
        assert_eq!(ADBLOCK_MAX_SCOPED_PATTERNS, 250);
        for p in &pats {
            assert!(p.starts_with("https://") && p.ends_with("/*"), "{p}");
            assert!(!["*", "*://*", "*://*/*", "http://*/*", "https://*/*"].contains(&p.as_str()), "{p}");
            assert!(!p.contains("localhost") && !p.contains("127.0.0.1") && !p.contains("::1"), "{p}");
        }
        let cfg = AdblockConfig { enabled: true, domains: many.clone(), ..Default::default() };
        let rules = build_adblock_rules(&cfg);
        assert_eq!(rules.scoped.len(), ADBLOCK_MAX_SCOPED_PATTERNS);
        assert_eq!(rules.overflow.len(), (400 - 125) * 2, "domains past the cap go to the CDP list");
        assert!(rules.overflow.iter().all(|p| p.starts_with("*://") && p.ends_with("/*") && !p.contains("localhost")));
        assert_eq!(clean_cdp_pattern("*://*.ads.example.org/*").as_deref(), Some("*://*.ads.example.org/*"));
        for bad in ["*", "*://*/*", "*://localhost/*", "https://x.com/*", "*://*.127.0.0.1/*"] {
            assert!(clean_cdp_pattern(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn adblock_decision_exempts_documents_loopback_and_allowlisted_sites() {
        let cfg = AdblockConfig {
            enabled: true,
            domains: vec!["doubleclick.net".into(), "localhost".into()],
            allowlist: vec!["news.example.org".into()],
            ..Default::default()
        };
        let r = build_adblock_rules(&cfg);
        assert!(adblock_decision(&r, "https://ads.doubleclick.net/x.js", "https://site.example.com/", false));
        assert!(!adblock_decision(&r, "https://ads.doubleclick.net/x.js", "https://site.example.com/", true), "top-level documents load");
        assert!(!adblock_decision(&r, "https://notdoubleclick.net/x.js", "https://site.example.com/", false), "label-aligned suffix");
        assert!(!adblock_decision(&r, "https://doubleclick.net/x", "https://m.news.example.org/a", false), "allowlisted page");
        assert!(!adblock_decision(&r, "http://localhost:3000/api", "https://site.example.com/", false), "loopback is exempt");
        assert!(!adblock_decision(&r, "data:text/plain,doubleclick.net", "", false));
        assert!(!adblock_decision(&r, "not a url", "", false));
    }

    #[test]
    fn cosmetic_selectors_are_strictly_validated() {
        for ok in ["ins.adsbygoogle", "[id^=\"div-gpt-ad\"]", "div.ad-box > iframe", "a.ad:not(.keep)", "li.promo:nth-child(2n+1)", ".a, #b"] {
            assert_eq!(clean_cosmetic_selector(ok).as_deref(), Some(ok), "{ok}");
        }
        for bad in ["a{color:red}", "a;b", "@import url(x)", "x[style*=url(x)]", "a\\62", "</style><script>", "div /* c */", ".x:foo(b)", "[a=\"b]", "a)", "", "*", "body", "html", "div", "script", "a:not(.keep)", ".ok, body"] {
            assert!(clean_cosmetic_selector(bad).is_none(), "{bad}");
        }
        let css = cosmetic_css(&["ins.adsbygoogle".into(), ".OUTBRAIN".into()]);
        assert_eq!(css, "ins.adsbygoogle { display: none !important; }\n.OUTBRAIN { display: none !important; }");
        let js = cosmetic_apply_js(Some("a { display: none !important; }"));
        assert!(js.contains("hmd-adblock-cosmetic") && js.contains("\"a { display: none !important; }\""));
        assert!(cosmetic_apply_js(None).ends_with("(null);"));
    }

    #[test]
    fn adblock_page_plan_removes_cosmetics_when_disabled_or_allowlisted() {
        let ab = Adblock::default();
        let cfg = AdblockConfig {
            enabled: true,
            domains: (0..200).map(|i| format!("t{i}.example.net")).collect(),
            allowlist: vec!["ok.example.org".into()],
            cosmetic_selectors: vec![".ad-slot".into()],
            ..Default::default()
        };
        *ab.rules.write().unwrap() = build_adblock_rules(&cfg);
        ab.enabled.store(true, Ordering::SeqCst);
        ab.cosmetic.store(true, Ordering::SeqCst);
        let (css, overflow) = adblock_page_plan(&ab, "https://site.example.com/").unwrap();
        assert!(css.is_some() && !overflow.is_empty());
        let (css, overflow) = adblock_page_plan(&ab, "https://ok.example.org/").unwrap();
        assert!(css.is_none() && overflow.is_empty(), "allowlisted site: nothing applied");
        let (css, overflow) = adblock_page_plan(&ab, "http://localhost:5173/").unwrap();
        assert!(css.is_none() && overflow.is_empty(), "local dev pages are always exempt");
        ab.enabled.store(false, Ordering::SeqCst);
        let (css, overflow) = adblock_page_plan(&ab, "https://site.example.com/").unwrap();
        assert!(css.is_none() && overflow.is_empty(), "disabled: removed at once");
    }

    #[test]
    fn fill_pane_theater_is_embedded_and_reversible() {
        assert!(BROWSER_UX_INIT_JS.contains("window.__hmdToggleFillPane"));
        assert!(BROWSER_UX_INIT_JS.contains("data-hmd-fill-pane"));
        assert!(BROWSER_UX_INIT_JS.contains("shadowRoot"));
        assert!(BROWSER_UX_INIT_JS.contains("'Escape'"));
        assert!(BROWSER_UX_INIT_JS.contains("hmd-theater-full"), "YouTube theater CSS stays");
    }

    #[test]
    fn host_lens_steps_match_the_page_steps() {
        assert_eq!(step_lens_scale(1.0, "hmd_lens:in"), Some(1.15));
        assert_eq!(step_lens_scale(1.15, "hmd_lens:out"), Some(1.0));
        assert_eq!(step_lens_scale(2.0, "hmd_lens:reset"), Some(1.0));
    }

    #[test]
    fn strip_edge_ua_token_removes_only_the_edge_token() {
        let edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36 Edg/131.0.2903.70";
        let chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.86 Safari/537.36";
        assert_eq!(strip_edge_ua_token(edge), chrome, "exact real Chromium version kept");
        assert_eq!(strip_edge_ua_token(chrome), chrome, "a clean Chrome UA is unchanged");
        let mid = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 EdgA/131.0.0.0 Mobile Safari/537.36";
        assert_eq!(
            strip_edge_ua_token(mid),
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
        );
        let w = strip_edge_ua_token(&format!("{chrome} EdgW/131.0.0.0"));
        assert_eq!(w, chrome);
        for out in [strip_edge_ua_token(edge), strip_edge_ua_token(mid), w] {
            assert!(!out.contains("  ") && !out.starts_with(' ') && !out.ends_with(' '), "no double / stray spaces: {out:?}");
            assert!(!out.contains("Edg"), "{out}");
            assert!(out.contains("AppleWebKit/537.36") && out.contains("Chrome/131.") && out.contains("Safari/537.36"));
        }
        assert_eq!(strip_edge_ua_token(""), "");
    }

    #[test]
    fn browser_download_nags_are_hidden_on_google_only_and_never_results_or_sign_in() {
        let js = BROWSER_UX_INIT_JS;
        assert!(js.contains("hmd-no-browser-nag"));
        assert!(js.contains(r#"iframe[name="callout"][src*="ogs.google.com/widget/callout"]"#));
        assert!(js.contains(r#"div[aria-label*="Choose Chrome"]"#));
        assert!(js.contains(r#"div[data-promo-id*="chrome"]"#));
        let at = js.find("hmd-no-browser-nag").unwrap_or(0);
        let rule = &js[at..at + 600.min(js.len() - at)];
        assert!(!rule.contains("#search") && !rule.contains("accounts.google.com") && !rule.contains("#rso"), "never hides results / sign-in");
        assert!(js.contains(r"(^|\.)google\.[a-z.]+$"), "scoped to Google hosts");
    }

    #[test]
    fn v253_agent_opener_origin_mismatch_and_signin_escalation() {
        assert!(is_agent_opener("agent-bee-0123456789"));
        assert!(is_agent_opener("agent-chat"));
        assert!(!is_agent_opener("agent-"));
        assert!(!is_agent_opener("t3"));

        assert_eq!(origin_mismatch(Some("https://example.com"), "https://example.com"), Ok(None));
        assert_eq!(
            origin_mismatch(Some("https://example.com"), "https://other.example.com"),
            Ok(Some("https://other.example.com".to_string()))
        );
        assert_eq!(
            origin_mismatch(Some("https://example.com"), "null"),
            Ok(Some("null".to_string()))
        );
        assert!(origin_mismatch(None, "https://example.com").is_err());
        assert!(origin_mismatch(Some("   "), "https://example.com").is_err());

        let mut oauth = json!({
            "kind": "",
            "detail": "button \"Authorize\"",
            "href": concat!("https://github.com", "/login/oauth/authorize?client_id=1")
        });
        escalate_sign_in(&mut oauth);
        assert_eq!(oauth["kind"], "password");
        assert!(oauth["detail"].as_str().unwrap_or("").starts_with("sign-in / consent page: "));

        let mut buy = json!({
            "kind": "purchase",
            "detail": "button \"Pay\"",
            "href": "https://accounts.google.com/o/oauth2/auth"
        });
        escalate_sign_in(&mut buy);
        assert_eq!(buy["kind"], "purchase", "purchase kind is preserved");

        let mut normal = json!({
            "kind": "",
            "detail": "button \"Next\"",
            "href": "https://example.com/docs"
        });
        escalate_sign_in(&mut normal);
        assert_eq!(normal["kind"], "", "normal pages stay untouched");

        let pre_js = agent_preflight_js("#x", false, false, None);
        for blob in [pre_js.as_str(), AGENT_SUBMIT_JS] {
            assert!(blob.contains("one-time-code"), "OTP autocomplete check required");
            assert!(blob.contains("passw|cvv|cvc|card.?num|otp|2fa|mfa|one.?time"), "OTP regex required");
            assert!(blob.contains("authori[sz]e|grant access|allow access|continue as"), "consent regex required");
        }
    }
}
