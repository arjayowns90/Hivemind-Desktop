//! Windows Volume Mixer / EarTrumpet branding (v1.2.11; event-driven since v1.3.26; split main/Browser v2.1.6).
//!
//! Owns: the names, icon and grouping of our own sound sessions, and the two silent sessions that keep both sliders listed.
//! Does NOT own: playing or pausing anything (AUD-05), and never a session of another program.
//! Data flow: Core Audio event -> message to the worker -> process tree check -> name, icon and group, written only when wrong.
//! Partners: lib.rs (start and stop), native_browser.rs (reports the process that runs the Browser pages).
//! Rules: AUD-01, AUD-02, AUD-03, AUD-04, AUD-07, AUD-08.
//!
//! WebView2 plays page audio from its own `msedgewebview2.exe --utility-sub-type=audio.mojom.AudioService` child
//! process, started lazily (on the first sound) once per WebView2 ENVIRONMENT. Hivemind runs two environments:
//! the app UI (`main`, popouts; default data folder) and the native Browser tabs (`browser-profile-native`). Each has
//! its own WebView2 browser process and therefore its own audio-service process and Core Audio session.
//! Unbranded, the mixer labels them "msedgewebview2" with the runtime exe's Edge icon, and both look identical.
//!
//! Root cause of the v2.1.6 report (Edge icon + app and Browser audio not told apart): every session in our tree got
//! one name and no grouping parameter, so the main and Browser sliders were indistinguishable, and Windows grouped
//! them by its own default rules. Fix: classify each session by the WebView2 environment that owns it.
//! * Browser tabs report their WebView2 `BrowserProcessId` (`note_browser_process`), stored with its creation time
//!   so a recycled PID can never match. A session whose parent chain reaches that process is the Browser:
//!   "Hivemind Browser" + `BROWSER_GROUP`. Every other session in our tree (main UI, popouts, backend voice) is
//!   "Hivemind Desktop" + `MAIN_GROUP`. Both use the Hivemind exe icon (`<exe>,0`).
//! * The grouping GUIDs are fixed, so audio-service processes that are re-created later rejoin the same slider.
//!
//! One background MTA thread, driven by Core Audio events instead of a timer:
//! * `IAudioSessionNotification::OnSessionCreated` on EVERY active render endpoint brands each new session as
//!   soon as Windows creates it.
//! * `IMMNotificationClient` (device added / removed / state / default changed) triggers a rescan, which
//!   registers on new endpoints, drops removed ones, and brands sessions that already exist.
//! * A newly reported Browser process also triggers a rescan, so a session branded before the report is fixed.
//! * Only sessions whose PID is in our own process tree are touched (never another app's WebView2). The tree
//!   walk checks creation times, so a recycled PID cannot pull a foreign process into the tree.
//!
//! v2.4.1:
//! * The icon is a real standalone `.ico` (`<dataDir>\hivemind-mixer.ico`, written once from the embedded app icon),
//!   because `"<exe>,0"` (and any `\\?\` path) left the Edge logo in the Windows 10 Settings mixer and EarTrumpet.
//! * Chromium's audio service can rename / re-icon its session milliseconds AFTER `OnSessionCreated`. Every session
//!   we brand gets an `IAudioSessionEvents` watch; `OnDisplayNameChanged` / `OnIconPathChanged` /
//!   `OnGroupingParamChanged` only post `Msg::Rebrand` so the worker puts our brand back. Watches are unregistered
//!   on `OnSessionDisconnected` / expiry and in `Brander::drop`.
//! * Two silent anchor sessions (an `IAudioClient` per slider on the default render endpoint, initialized but NEVER
//!   started: zero CPU, zero audio) keep BOTH "Hivemind Desktop" and "Hivemind Browser" visible in the mixer at all times.
//!
//! COM callbacks only post a message to the worker channel, so they never block audiosrv or the UI thread.
//! Every failure is swallowed. If there is no audio endpoint, the worker idles until a device appears.
//! `stop()` unregisters every callback, releases every COM pointer, then calls `CoUninitialize`.

use std::collections::{HashMap, HashSet};

// ==== Names and groups — the two sliders ====
/// The label the main app's audio sessions show in the Windows Volume Mixer.
pub(crate) const AUDIO_SESSION_NAME: &str = "Hivemind Desktop";
/// The label the native Browser tabs' audio sessions show in the Windows Volume Mixer.
pub(crate) const BROWSER_SESSION_NAME: &str = "Hivemind Browser";
/// Fixed `SetGroupingParam` GUID for the main app: every main-app session (current and future) shares one slider.
pub(crate) const MAIN_GROUP: u128 = 0x9b3f6c2e_51d4_4a8e_b7c1_6e2d0f4a8c11;
/// Fixed `SetGroupingParam` GUID for the Browser tabs. MUST differ from `MAIN_GROUP` (separate slider).
pub(crate) const BROWSER_GROUP: u128 = 0xd27a8e41_3c6b_4f95_a0e8_17b5c9d2e3f4;

/// Which Hivemind slider a session belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionKind {
    Main,
    Browser,
}

impl SessionKind {
    pub(crate) fn display_name(self) -> &'static str {
        match self {
            SessionKind::Main => AUDIO_SESSION_NAME,
            SessionKind::Browser => BROWSER_SESSION_NAME,
        }
    }

    pub(crate) fn grouping(self) -> u128 {
        match self {
            SessionKind::Main => MAIN_GROUP,
            SessionKind::Browser => BROWSER_GROUP,
        }
    }
}

// ==== Mixer icon — a real file, written once (AUD-07) ====
/// The Hivemind app icon, embedded so the mixer can be handed a real standalone `.ico` file (v2.4.1).
pub(crate) const MIXER_ICON: &[u8] = include_bytes!("../icons/icon.ico");
/// File name of the standalone mixer icon written into the data folder.
pub(crate) const MIXER_ICON_FILE: &str = "hivemind-mixer.ico";

/// Drop a `\\?\` (or `\\?\UNC\`) verbatim prefix: several icon loaders (Windows 10 Settings "App volume and device
/// preferences", EarTrumpet) cannot resolve a verbatim path, so they fall back to the runtime's Edge icon.
pub(crate) fn strip_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
}

/// Fallback `"<exe>,0"`: the first icon group in the exe (Tauri embeds `icons/icon.ico` as the app icon at index 0),
/// without any `\\?\` prefix. Only used when the standalone `.ico` could not be written.
pub(crate) fn icon_path_for(exe: &std::path::Path) -> String {
    format!("{},0", strip_verbatim_prefix(&exe.display().to_string()))
}

/// Write `MIXER_ICON` to `<dir>\hivemind-mixer.ico` once, atomically (temp file + rename), and return its path.
/// An existing file with identical bytes is reused untouched. `None` on any I/O failure.
pub(crate) fn ensure_mixer_icon(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let target = dir.join(MIXER_ICON_FILE);
    if std::fs::read(&target).map(|b| b == MIXER_ICON).unwrap_or(false) {
        return Some(target);
    }
    std::fs::create_dir_all(dir).ok()?;
    let tmp = dir.join(format!("{MIXER_ICON_FILE}.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, MIXER_ICON).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return None;
    }
    if std::fs::rename(&tmp, &target).is_err() {
        let _ = std::fs::remove_file(&tmp);
        // A concurrent instance may have won the rename; accept its identical file.
        return std::fs::read(&target).ok().filter(|b| b == MIXER_ICON).map(|_| target);
    }
    Some(target)
}

/// The icon path handed to `SetIconPath`: the standalone `.ico` in the data folder (works in classic `sndvol.exe`,
/// the Windows 10 Settings mixer and EarTrumpet alike), else the cleaned `"<exe>,0"` fallback.
pub(crate) fn mixer_icon_path(data_dir: Option<&std::path::Path>, exe: &std::path::Path) -> String {
    data_dir
        .and_then(ensure_mixer_icon)
        .map(|p| strip_verbatim_prefix(&p.display().to_string()))
        .unwrap_or_else(|| icon_path_for(exe))
}

// ==== Silent anchors — when to open them again (AUD-08) ====
/// The two permanent, silent Volume Mixer anchor sessions (one per slider) and their session GUIDs. Reusing the
/// slider's grouping GUID as the anchor's session GUID keeps both anchors distinct within our process.
pub(crate) const ANCHOR_KINDS: [SessionKind; 2] = [SessionKind::Main, SessionKind::Browser];

/// v2.4.2 (AUD-08): consecutive same-device anchor reopen attempts before the worker waits for the next device event.
pub(crate) const ANCHOR_REOPEN_MAX_ATTEMPTS: u32 = 5;
/// v2.4.2 (AUD-08): backoff between same-device reopen attempts: 0, 250 ms, 500 ms, 1 s, 2 s ... capped at 30 s.
pub(crate) const ANCHOR_REOPEN_BASE_MS: u64 = 250;
pub(crate) const ANCHOR_REOPEN_MAX_BACKOFF_MS: u64 = 30_000;
/// v2.4.2 (AUD-08): anchors that stayed up this long since the last reopen count as healthy again (attempts reset).
pub(crate) const ANCHOR_REOPEN_HEALTHY_MS: u64 = 60_000;

/// What `open_anchors()` should do now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AnchorStep {
    /// Both anchors are open on the current default endpoint.
    Keep,
    /// The default endpoint changed: close everything and open both anchors there.
    ReopenAll,
    /// Same endpoint, but an anchor disconnected (audio service restart, format change, exclusive mode): reopen
    /// only the missing slot(s) right now, WITHOUT waiting for a device switch.
    ReopenMissing,
    /// Same endpoint, still inside the backoff window: the next worker event retries (no timer, no poll).
    Defer,
    /// Too many failed reopens in a row: wait for a device event (`Rescan` resets) so a dead service never spins.
    GiveUp,
}

/// v2.4.2 (AUD-08): pure, platform-independent recovery policy for the two silent anchors (unit-tested below).
#[derive(Clone, Debug, Default)]
pub(crate) struct AnchorRecovery {
    device: String,
    attempts: u32,
    last_attempt_ms: Option<u64>,
}

impl AnchorRecovery {
    pub(crate) fn backoff_ms(attempts: u32) -> u64 {
        if attempts == 0 {
            0
        } else {
            (ANCHOR_REOPEN_BASE_MS << (attempts - 1).min(16)).min(ANCHOR_REOPEN_MAX_BACKOFF_MS)
        }
    }

    fn effective_attempts(&self, now_ms: u64) -> u32 {
        match self.last_attempt_ms {
            Some(last) if now_ms.saturating_sub(last) >= ANCHOR_REOPEN_HEALTHY_MS => 0,
            _ => self.attempts,
        }
    }

    /// Decide from the current default endpoint id and how many anchors are still open (and alive).
    pub(crate) fn plan(&self, device: &str, open: usize, now_ms: u64) -> AnchorStep {
        if device != self.device {
            return AnchorStep::ReopenAll;
        }
        if open >= ANCHOR_KINDS.len() {
            return AnchorStep::Keep;
        }
        let attempts = self.effective_attempts(now_ms);
        if attempts >= ANCHOR_REOPEN_MAX_ATTEMPTS {
            return AnchorStep::GiveUp;
        }
        match self.last_attempt_ms {
            Some(last) if attempts > 0 && now_ms.saturating_sub(last) < Self::backoff_ms(attempts) => AnchorStep::Defer,
            _ => AnchorStep::ReopenMissing,
        }
    }

    /// An (re)open attempt is about to run on `device`.
    pub(crate) fn note_attempt(&mut self, device: &str, now_ms: u64) {
        if device != self.device {
            self.device = device.to_string();
            self.attempts = 0;
        } else {
            self.attempts = self.effective_attempts(now_ms);
        }
        self.attempts = self.attempts.saturating_add(1);
        self.last_attempt_ms = Some(now_ms);
    }

    /// A real device event (`Rescan`): give the anchors a fresh set of attempts.
    pub(crate) fn reset(&mut self) {
        self.attempts = 0;
        self.last_attempt_ms = None;
    }
}

// ==== Whose session is it — process tree and slider (AUD-03) ====
/// One row of a process snapshot. `created` is the process creation time (FILETIME ticks); 0 = unknown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ProcEntry {
    pub pid: u32,
    pub parent: u32,
    pub created: u64,
}

/// `root` plus all of its descendants in `procs` (any snapshot order). A process joins the tree only if its
/// parent is already in the tree AND it was not created before that parent. Windows keeps a dead parent's PID
/// in `th32ParentProcessID`, so without the time check an orphan of an unrelated, exited process would join our
/// tree when that PID is recycled by one of our processes. Unknown times (0) fall back to the parent link alone.
pub(crate) fn descendants(root: u32, procs: &[ProcEntry]) -> HashSet<u32> {
    let created: HashMap<u32, u64> = procs.iter().map(|p| (p.pid, p.created)).collect();
    let mut tree = HashSet::from([root]);
    loop {
        let before = tree.len();
        for p in procs {
            if p.pid == 0 || p.pid == p.parent || tree.contains(&p.pid) || !tree.contains(&p.parent) {
                continue;
            }
            let parent_created = created.get(&p.parent).copied().unwrap_or(0);
            if p.created != 0 && parent_created != 0 && p.created < parent_created {
                continue; // stale parent link: this process is older than the PID's current owner
            }
            tree.insert(p.pid);
        }
        if tree.len() == before {
            return tree;
        }
    }
}

/// True only for a real process (not the System Sounds session, PID 0) that belongs to our tree.
pub(crate) fn session_is_ours(pid: u32, tree: &HashSet<u32>) -> bool {
    pid != 0 && tree.contains(&pid)
}

/// The slider a session belongs to, or `None` if it is not ours (never touch it). Walks from the session's process
/// up its parent chain inside our tree; reaching a reported Browser WebView2 process `(pid, created)` means Browser,
/// anything else in our tree is the main app. `procs` maps PID -> snapshot row.
pub(crate) fn classify(
    pid: u32,
    tree: &HashSet<u32>,
    procs: &HashMap<u32, ProcEntry>,
    browser_roots: &HashSet<(u32, u64)>,
) -> Option<SessionKind> {
    if !session_is_ours(pid, tree) {
        return None;
    }
    let mut cur = pid;
    for _ in 0..64 {
        let created = procs.get(&cur).map(|p| p.created).unwrap_or(0);
        if browser_roots.contains(&(cur, created)) {
            return Some(SessionKind::Browser);
        }
        match procs.get(&cur) {
            Some(p) if p.parent != cur && tree.contains(&p.parent) => cur = p.parent,
            _ => break,
        }
    }
    Some(SessionKind::Main)
}

/// Which properties of one of our sessions still need a write. Writing only on change keeps mixers from being
/// spammed with change notifications.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BrandPlan {
    pub set_name: bool,
    pub set_icon: bool,
    pub set_group: bool,
}

pub(crate) fn brand_plan(kind: SessionKind, current_name: &str, current_icon: &str, current_group: u128, icon_path: &str) -> BrandPlan {
    BrandPlan {
        set_name: current_name != kind.display_name(),
        set_icon: current_icon != icon_path,
        set_group: current_group != kind.grouping(),
    }
}

// ==== Public calls — they do nothing outside Windows ====
#[cfg(windows)]
pub(crate) use imp::{note_browser_process, start, stop};

#[cfg(not(windows))]
pub(crate) fn start() {}
#[cfg(not(windows))]
pub(crate) fn stop() {}
#[cfg(not(windows))]
pub(crate) fn note_browser_process(_pid: u32) {}

#[cfg(windows)]
mod imp {
    use super::{brand_plan, classify, descendants, mixer_icon_path, AnchorRecovery, AnchorStep, ProcEntry, SessionKind, ANCHOR_KINDS};
    use std::collections::{HashMap, HashSet};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::sync::Mutex;
    use std::thread::JoinHandle;
    use windows::core::{implement, Interface, Ref, Result as WinResult, BOOL, GUID, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, FILETIME, PROPERTYKEY};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, AudioSessionDisconnectReason, AudioSessionState, AudioSessionStateExpired, EDataFlow, ERole,
        IAudioClient, IAudioSessionControl, IAudioSessionControl2, IAudioSessionEvents, IAudioSessionEvents_Impl,
        IAudioSessionManager2, IAudioSessionNotification, IAudioSessionNotification_Impl, IMMDeviceEnumerator,
        IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED, DEVICE_STATE,
        DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    // ==== Messages and Core Audio callbacks — callbacks only post (AUD-02) ====
    /// A session interface handed from an audiosrv callback thread to the worker. SAFETY: both threads are in the
    /// process MTA (the worker calls `CoInitializeEx(COINIT_MULTITHREADED)`, and Core Audio delivers callbacks
    /// on MTA RPC threads), so the interface pointer is valid on either thread without marshaling.
    struct SendSession(IAudioSessionControl);
    unsafe impl Send for SendSession {}

    enum Msg {
        Session(SendSession),
        /// A watched session's name / icon / grouping changed (e.g. Chromium overwrote our brand): re-apply it.
        Rebrand(SendSession),
        /// A watched session disconnected or expired: unregister its `IAudioSessionEvents` watch.
        Forget(String),
        Rescan,
        Stop,
    }

    /// `IAudioSessionEvents` on one branded session. Callbacks ONLY post to the worker channel (AUD-02).
    #[implement(IAudioSessionEvents)]
    struct BrandWatch {
        tx: Sender<Msg>,
        session: SendSession,
        key: String,
    }

    impl IAudioSessionEvents_Impl for BrandWatch_Impl {
        fn OnDisplayNameChanged(&self, _name: &PCWSTR, _ctx: *const GUID) -> WinResult<()> {
            let _ = self.tx.send(Msg::Rebrand(SendSession(self.session.0.clone())));
            Ok(())
        }
        fn OnIconPathChanged(&self, _icon: &PCWSTR, _ctx: *const GUID) -> WinResult<()> {
            let _ = self.tx.send(Msg::Rebrand(SendSession(self.session.0.clone())));
            Ok(())
        }
        fn OnSimpleVolumeChanged(&self, _volume: f32, _mute: BOOL, _ctx: *const GUID) -> WinResult<()> {
            Ok(())
        }
        fn OnChannelVolumeChanged(&self, _count: u32, _volumes: *const f32, _changed: u32, _ctx: *const GUID) -> WinResult<()> {
            Ok(())
        }
        fn OnGroupingParamChanged(&self, _group: *const GUID, _ctx: *const GUID) -> WinResult<()> {
            let _ = self.tx.send(Msg::Rebrand(SendSession(self.session.0.clone())));
            Ok(())
        }
        fn OnStateChanged(&self, state: AudioSessionState) -> WinResult<()> {
            if state == AudioSessionStateExpired {
                let _ = self.tx.send(Msg::Forget(self.key.clone()));
            }
            Ok(())
        }
        fn OnSessionDisconnected(&self, _reason: AudioSessionDisconnectReason) -> WinResult<()> {
            let _ = self.tx.send(Msg::Forget(self.key.clone()));
            Ok(())
        }
    }

    /// One silent anchor session: initialized on the default render endpoint but NEVER started (zero CPU, zero
    /// audio), so its slider stays listed in the Volume Mixer while nothing plays.
    struct Anchor {
        kind: SessionKind,
        key: String,
        control: IAudioSessionControl,
        _client: IAudioClient,
    }

    #[implement(IAudioSessionNotification)]
    struct SessionEvents {
        tx: Sender<Msg>,
    }

    impl IAudioSessionNotification_Impl for SessionEvents_Impl {
        fn OnSessionCreated(&self, newsession: Ref<'_, IAudioSessionControl>) -> WinResult<()> {
            if let Some(session) = newsession.as_ref() {
                let _ = self.tx.send(Msg::Session(SendSession(session.clone())));
            }
            Ok(())
        }
    }

    #[implement(IMMNotificationClient)]
    struct DeviceEvents {
        tx: Sender<Msg>,
    }

    impl IMMNotificationClient_Impl for DeviceEvents_Impl {
        fn OnDeviceStateChanged(&self, _id: &PCWSTR, _state: DEVICE_STATE) -> WinResult<()> {
            let _ = self.tx.send(Msg::Rescan);
            Ok(())
        }
        fn OnDeviceAdded(&self, _id: &PCWSTR) -> WinResult<()> {
            let _ = self.tx.send(Msg::Rescan);
            Ok(())
        }
        fn OnDeviceRemoved(&self, _id: &PCWSTR) -> WinResult<()> {
            let _ = self.tx.send(Msg::Rescan);
            Ok(())
        }
        fn OnDefaultDeviceChanged(&self, flow: EDataFlow, _role: ERole, _id: &PCWSTR) -> WinResult<()> {
            if flow == eRender {
                let _ = self.tx.send(Msg::Rescan);
            }
            Ok(())
        }
        fn OnPropertyValueChanged(&self, _id: &PCWSTR, _key: &PROPERTYKEY) -> WinResult<()> {
            Ok(())
        }
    }

    // ==== Strings, process times and the process tree ====
    fn take(p: PWSTR) -> String {
        if p.is_null() {
            return String::new();
        }
        // SAFETY: Core Audio returned a CoTaskMemAlloc'd, NUL-terminated string that we own and free once.
        let s = unsafe { p.to_string() }.unwrap_or_default();
        unsafe { CoTaskMemFree(Some(p.0 as *const _)) };
        s
    }

    fn creation_time(pid: u32) -> u64 {
        // SAFETY: the handle is closed on every path; GetProcessTimes only writes into our locals.
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return 0 };
            let (mut created, mut exited, mut kernel, mut user) =
                (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
            let ok = GetProcessTimes(h, &mut created, &mut exited, &mut kernel, &mut user).is_ok();
            let _ = CloseHandle(h);
            if ok {
                ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64
            } else {
                0
            }
        }
    }

    /// Native Browser WebView2 browser processes reported by `note_browser_process`, as `(pid, creation time)`.
    /// Never pruned: an exited entry can never match again (its creation time differs from any PID reuse), and
    /// one entry per Browser-environment start is tiny.
    static BROWSER_ROOTS: Mutex<Option<HashSet<(u32, u64)>>> = Mutex::new(None);

    fn browser_roots() -> HashSet<(u32, u64)> {
        BROWSER_ROOTS.lock().ok().and_then(|g| g.clone()).unwrap_or_default()
    }

    /// Record a native Browser tab's WebView2 browser process (`ICoreWebView2::BrowserProcessId`). Its audio
    /// service is then branded "Hivemind Browser". A new entry makes the worker rescan, so a session that was branded
    /// as the main app before this report moves to the Browser slider right away. Cheap and non-blocking.
    pub(crate) fn note_browser_process(pid: u32) {
        if pid == 0 || pid == std::process::id() {
            return;
        }
        let key = (pid, creation_time(pid));
        let added = BROWSER_ROOTS.lock().map(|mut g| g.get_or_insert_with(HashSet::new).insert(key)).unwrap_or(false);
        if added {
            if let Ok(slot) = WORKER.lock() {
                if let Some(worker) = slot.as_ref() {
                    let _ = worker.tx.send(Msg::Rescan);
                }
            }
        }
    }

    /// This process + all of its live descendants (WebView2 browser, GPU, renderer and audio-service processes),
    /// plus their snapshot rows by PID (for the parent-chain walk in `classify`).
    pub(crate) fn own_process_tree() -> (HashSet<u32>, HashMap<u32, ProcEntry>) {
        let mut procs: Vec<ProcEntry> = Vec::new();
        // SAFETY: the snapshot handle is closed on every path; PROCESSENTRY32W is sized as the API requires.
        unsafe {
            if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
                let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
                if Process32FirstW(snap, &mut entry).is_ok() {
                    loop {
                        procs.push(ProcEntry { pid: entry.th32ProcessID, parent: entry.th32ParentProcessID, created: 0 });
                        if Process32NextW(snap, &mut entry).is_err() {
                            break;
                        }
                    }
                }
                let _ = CloseHandle(snap);
            }
        }
        for p in procs.iter_mut() {
            p.created = creation_time(p.pid);
        }
        let tree = descendants(std::process::id(), &procs);
        let rows = procs.into_iter().filter(|p| tree.contains(&p.pid)).map(|p| (p.pid, p)).collect();
        (tree, rows)
    }

    // ==== The brander — endpoints, watches, anchors and the writing itself ====
    /// Worker-thread state. Dropping it unregisters every callback before the COM pointers are released.
    struct Brander {
        tx: Sender<Msg>,
        devices: IMMDeviceEnumerator,
        device_events: IMMNotificationClient,
        session_events: IAudioSessionNotification,
        endpoints: HashMap<String, IAudioSessionManager2>,
        /// `IAudioSessionEvents` watches by session instance identifier (unregistered on disconnect and in drop).
        watches: HashMap<String, (IAudioSessionControl, IAudioSessionEvents)>,
        /// The two silent anchors and the default render endpoint they were opened on.
        anchors: Vec<Anchor>,
        anchor_device: String,
        /// v2.4.2 (AUD-08): same-device anchor recovery (attempt cap + backoff) and the worker's monotonic clock.
        anchor_recovery: AnchorRecovery,
        started: std::time::Instant,
        tree: HashSet<u32>,
        procs: HashMap<u32, ProcEntry>,
        icon_path: String,
        icon: HSTRING,
    }

    fn instance_key(session: &IAudioSessionControl) -> Option<String> {
        let control2 = session.cast::<IAudioSessionControl2>().ok()?;
        // SAFETY: plain COM call; the returned string is owned and freed by `take`.
        let key = unsafe { control2.GetSessionInstanceIdentifier() }.map(take).ok()?;
        (!key.is_empty()).then_some(key)
    }

    impl Brander {
        fn new(tx: &Sender<Msg>, icon_path: String) -> Option<Self> {
            // SAFETY: plain COM calls on an MTA thread; failures return None (no audio service = nothing to do).
            let devices: IMMDeviceEnumerator = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.ok()?;
            let device_events: IMMNotificationClient = DeviceEvents { tx: tx.clone() }.into();
            unsafe { devices.RegisterEndpointNotificationCallback(&device_events) }.ok()?;
            Some(Self {
                tx: tx.clone(),
                devices,
                device_events,
                session_events: SessionEvents { tx: tx.clone() }.into(),
                endpoints: HashMap::new(),
                watches: HashMap::new(),
                anchors: Vec::new(),
                anchor_device: String::new(),
                anchor_recovery: AnchorRecovery::default(),
                started: std::time::Instant::now(),
                tree: HashSet::new(),
                procs: HashMap::new(),
                icon: HSTRING::from(icon_path.as_str()),
                icon_path,
            })
        }

        /// Register an `IAudioSessionEvents` watch on a branded session (once per session instance).
        fn watch(&mut self, session: &IAudioSessionControl, key: &str) {
            if self.watches.contains_key(key) {
                return;
            }
            let events: IAudioSessionEvents =
                BrandWatch { tx: self.tx.clone(), session: SendSession(session.clone()), key: key.to_string() }.into();
            // SAFETY: plain COM call; the pair is kept so exactly this registration is undone later.
            if unsafe { session.RegisterAudioSessionNotification(&events) }.is_ok() {
                self.watches.insert(key.to_string(), (session.clone(), events));
            }
        }

        /// Undo one watch (session disconnected / expired, or its anchor is being replaced). Returns true when the
        /// key was one of our silent anchors (its slot is now missing).
        fn forget(&mut self, key: &str) -> bool {
            if let Some((session, events)) = self.watches.remove(key) {
                let _ = unsafe { session.UnregisterAudioSessionNotification(&events) };
            }
            let before = self.anchors.len();
            self.anchors.retain(|a| a.key != key);
            self.anchors.len() != before
        }

        /// v2.4.2 (AUD-08): `Msg::Forget`. An anchor that disconnected on the SAME device (audio service restart,
        /// sample-rate change, exclusive-mode takeover) is reopened at once instead of waiting for a device switch.
        fn forget_and_recover(&mut self, key: &str) {
            if self.forget(key) {
                self.open_anchors();
            }
        }

        fn close_anchors(&mut self) {
            let keys: Vec<String> = self.anchors.iter().map(|a| a.key.clone()).collect();
            for key in keys {
                self.forget(&key);
            }
            self.anchors.clear(); // releases each IAudioClient: the never-started session goes away with it
            self.anchor_device.clear();
        }

        /// Keep one silent, never-started anchor session per slider on the CURRENT default render endpoint, so both
        /// sliders stay listed even when nothing plays. All are reopened when the default endpoint changes; on the
        /// SAME endpoint a disconnected / expired anchor slot is reopened alone (v2.4.2 AUD-08, `AnchorRecovery`
        /// caps and backs off the attempts); otherwise the existing anchors are just re-branded.
        fn open_anchors(&mut self) {
            // SAFETY: plain COM calls; every failure leaves the anchors closed until the next device event.
            let default = unsafe { self.devices.GetDefaultAudioEndpoint(eRender, eConsole) }.ok();
            let Some(device) = default else {
                self.close_anchors();
                return;
            };
            let id = unsafe { device.GetId() }.map(take).unwrap_or_default();
            // Liveness: an anchor whose session expired is a missing slot, even if no disconnect event arrived.
            let dead: Vec<String> = self
                .anchors
                .iter()
                .filter(|a| matches!(unsafe { a.control.GetState() }, Ok(state) if state == AudioSessionStateExpired))
                .map(|a| a.key.clone())
                .collect();
            for key in dead {
                self.forget(&key);
            }
            let now_ms = u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX);
            match self.anchor_recovery.plan(&id, self.anchors.len(), now_ms) {
                AnchorStep::Keep | AnchorStep::Defer | AnchorStep::GiveUp => return,
                AnchorStep::ReopenAll => self.close_anchors(),
                AnchorStep::ReopenMissing => {}
            }
            self.anchor_recovery.note_attempt(&id, now_ms);
            for kind in ANCHOR_KINDS {
                if self.anchors.iter().any(|a| a.kind == kind) {
                    continue; // this slot is still alive on the same endpoint
                }
                let guid = GUID::from_u128(kind.grouping());
                // SAFETY: the mix format is CoTaskMemAlloc'd by GetMixFormat and freed exactly once right after
                // Initialize copies it. Start() is deliberately NEVER called: zero CPU, zero audio.
                let opened = unsafe {
                    let Ok(client) = device.Activate::<IAudioClient>(CLSCTX_ALL, None) else { continue };
                    let Ok(format) = client.GetMixFormat() else { continue };
                    if format.is_null() {
                        continue;
                    }
                    let init = client.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1_000_000, 0, format, Some(&guid));
                    CoTaskMemFree(Some(format as *const _));
                    if init.is_err() {
                        continue;
                    }
                    client.GetService::<IAudioSessionControl>().ok().map(|control| (client, control))
                };
                let Some((client, control)) = opened else { continue };
                apply_brand(&control, kind, &self.icon_path, &self.icon);
                let Some(key) = instance_key(&control) else { continue };
                self.watch(&control, &key);
                self.anchors.push(Anchor { kind, key, control, _client: client });
            }
            self.anchor_device = id;
        }

        fn refresh_tree(&mut self) {
            (self.tree, self.procs) = own_process_tree();
        }

        /// Sync the registrations with the current ACTIVE render endpoints and brand every existing session.
        fn rescan(&mut self) {
            self.refresh_tree();
            let mut active: HashMap<String, windows::Win32::Media::Audio::IMMDevice> = HashMap::new();
            // SAFETY: plain COM calls; every failure skips that endpoint.
            unsafe {
                if let Ok(list) = self.devices.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
                    for i in 0..list.GetCount().unwrap_or(0) {
                        let Ok(device) = list.Item(i) else { continue };
                        let Ok(id) = device.GetId().map(take) else { continue };
                        active.insert(id, device);
                    }
                }
            }
            let gone: Vec<String> = self.endpoints.keys().filter(|id| !active.contains_key(*id)).cloned().collect();
            for id in gone {
                if let Some(manager) = self.endpoints.remove(&id) {
                    let _ = unsafe { manager.UnregisterSessionNotification(&self.session_events) };
                }
            }
            for (id, device) in active {
                if !self.endpoints.contains_key(&id) {
                    let Ok(manager) = (unsafe { device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) }) else { continue };
                    if unsafe { manager.RegisterSessionNotification(&self.session_events) }.is_err() {
                        continue;
                    }
                    self.endpoints.insert(id.clone(), manager);
                }
                // Enumerating AFTER registering is required for OnSessionCreated to fire (RegisterSessionNotification
                // docs), and it also brands sessions that already existed, so none can slip between the two.
                let Some(manager) = self.endpoints.get(&id) else { continue };
                let Ok(sessions) = (unsafe { manager.GetSessionEnumerator() }) else { continue };
                let sessions: Vec<IAudioSessionControl> =
                    (0..unsafe { sessions.GetCount() }.unwrap_or(0)).filter_map(|i| unsafe { sessions.GetSession(i) }.ok()).collect();
                for session in &sessions {
                    self.brand(session, false);
                }
            }
            self.anchor_recovery.reset(); // a device event: fresh reopen attempts
            self.open_anchors();
        }

        fn brand(&mut self, session: &IAudioSessionControl, refresh_tree_on_miss: bool) {
            let key = instance_key(session);
            // Our own anchors keep their own slider (they live in the host process, which `classify` calls Main).
            if let Some(anchor) = key.as_deref().and_then(|k| self.anchors.iter().find(|a| a.key == k)) {
                apply_brand(session, anchor.kind, &self.icon_path, &self.icon);
                return;
            }
            let Ok(control2) = session.cast::<IAudioSessionControl2>() else { return };
            let Ok(pid) = (unsafe { control2.GetProcessId() }) else { return };
            if pid != 0 && refresh_tree_on_miss && !self.tree.contains(&pid) {
                self.refresh_tree(); // a brand-new audio-service process: refresh once
            }
            let Some(kind) = classify(pid, &self.tree, &self.procs, &browser_roots()) else {
                return; // never touch another app's sessions (including other apps' WebView2)
            };
            apply_brand(session, kind, &self.icon_path, &self.icon);
            if let Some(key) = key {
                self.watch(session, &key); // Chromium may overwrite the brand later: re-brand on its change events
            }
        }
    }

    /// Write the name / icon / grouping GUID that `kind` needs, skipping values that are already right.
    fn apply_brand(session: &IAudioSessionControl, kind: SessionKind, icon_path: &str, icon: &HSTRING) {
        let ctx = GUID::zeroed();
        // SAFETY: plain COM calls on a live session interface; failures are ignored.
        unsafe {
            let name = session.GetDisplayName().map(take).unwrap_or_default();
            let current_icon = session.GetIconPath().map(take).unwrap_or_default();
            let group = session.GetGroupingParam().map(|g| g.to_u128()).unwrap_or(0);
            let plan = brand_plan(kind, &name, &current_icon, group, icon_path);
            if plan.set_name {
                let _ = session.SetDisplayName(&HSTRING::from(kind.display_name()), &ctx);
            }
            if plan.set_icon {
                let _ = session.SetIconPath(icon, &ctx);
            }
            if plan.set_group {
                let _ = session.SetGroupingParam(&GUID::from_u128(kind.grouping()), &ctx);
            }
        }
    }

    impl Drop for Brander {
        fn drop(&mut self) {
            // SAFETY: unregister exactly what was registered, on the registering thread, before release.
            for (session, events) in self.watches.values() {
                let _ = unsafe { session.UnregisterAudioSessionNotification(events) };
            }
            self.watches.clear();
            self.anchors.clear(); // release both silent anchor IAudioClients before CoUninitialize
            unsafe {
                for manager in self.endpoints.values() {
                    let _ = manager.UnregisterSessionNotification(&self.session_events);
                }
                let _ = self.devices.UnregisterEndpointNotificationCallback(&self.device_events);
            }
            self.endpoints.clear();
        }
    }

    // ==== Worker thread — loop, tear-down, start and stop ====
    fn run(rx: Receiver<Msg>, tx: Sender<Msg>, icon_path: String) {
        // Core Audio only delivers session notifications to an MTA client (RegisterSessionNotification remarks).
        // SAFETY: balanced below; CoUninitialize runs only when this call succeeded.
        let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
        if com_ok {
            if let Some(mut brander) = Brander::new(&tx, icon_path) {
                drop(tx); // only the COM callbacks (and the Worker handle) keep the channel open
                brander.rescan();
                while let Ok(msg) = rx.recv() {
                    match msg {
                        Msg::Stop => break,
                        Msg::Rescan => brander.rescan(),
                        Msg::Session(SendSession(session)) => brander.brand(&session, true),
                        Msg::Rebrand(SendSession(session)) => brander.brand(&session, false),
                        Msg::Forget(key) => brander.forget_and_recover(&key),
                    }
                }
                drop(brander); // unregister every callback first
            }
        }
        drop(rx); // release any queued session pointers while COM is still initialized
        if com_ok {
            unsafe { CoUninitialize() };
        }
    }

    /// A running branding worker. `stop` only signals (never blocks); `stop_and_join` also waits for teardown.
    pub(crate) struct Worker {
        tx: Sender<Msg>,
        thread: Option<JoinHandle<()>>,
    }

    impl Worker {
        pub(crate) fn spawn(icon_path: String) -> Option<Self> {
            let (tx, rx) = channel();
            let worker_tx = tx.clone();
            let thread = std::thread::Builder::new()
                .name("audio-branding".into())
                .spawn(move || {
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || run(rx, worker_tx, icon_path)));
                })
                .ok()?;
            Some(Self { tx, thread: Some(thread) })
        }

        pub(crate) fn stop(&self) {
            let _ = self.tx.send(Msg::Stop);
        }

        #[cfg_attr(not(test), allow(dead_code))]
        pub(crate) fn stop_and_join(mut self) -> bool {
            self.stop();
            self.thread.take().map(|t| t.join().is_ok()).unwrap_or(false)
        }
    }

    static WORKER: Mutex<Option<Worker>> = Mutex::new(None);

    /// Start the app-wide worker (idempotent). Never blocks the caller.
    pub(crate) fn start() {
        let Ok(exe) = std::env::current_exe() else { return };
        let Ok(mut slot) = WORKER.lock() else { return };
        if slot.is_none() {
            *slot = Worker::spawn(mixer_icon_path(crate::data_dir().as_deref(), &exe));
        }
    }

    /// Signal the app-wide worker to unregister and exit. Never blocks the caller (safe on the UI / exit path).
    pub(crate) fn stop() {
        if let Ok(mut slot) = WORKER.lock() {
            if let Some(worker) = slot.take() {
                worker.stop(); // dropping the handle detaches the thread; it finishes its own teardown
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::audio_branding::icon_path_for;

        fn spawn_idle_child() -> std::process::Child {
            use std::os::windows::process::CommandExt;
            // Hidden like every app launch (docs/FIX_REGISTRY.md PROC-002): a bare console child pops a cmd window during cargo test.
            std::process::Command::new("cmd")
                .args(["/d", "/c", "pause"])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .creation_flags(crate::CREATE_NO_WINDOW)
                .spawn()
                .expect("spawn cmd child")
        }

        #[test]
        fn own_process_tree_contains_self_and_a_live_child_but_not_the_parent() {
            let mut child = spawn_idle_child();
            let (tree, rows) = own_process_tree();
            let _ = child.kill();
            let _ = child.wait();
            assert!(tree.contains(&std::process::id()));
            assert!(tree.contains(&child.id()), "a child spawned after us is in the tree");
            assert!(!tree.contains(&0));
            assert_eq!(rows.get(&child.id()).map(|r| r.parent), Some(std::process::id()), "rows keep the parent link");
            assert!(rows.keys().all(|pid| tree.contains(pid)), "rows only hold processes in our tree");
        }

        #[test]
        fn a_reported_browser_process_is_classified_browser_and_the_rest_main() {
            let (mut browser, mut other) = (spawn_idle_child(), spawn_idle_child());
            note_browser_process(browser.id());
            note_browser_process(0); // ignored
            note_browser_process(std::process::id()); // our own host can never be the Browser
            let (tree, rows) = own_process_tree();
            let roots = browser_roots();
            let kinds = (
                classify(browser.id(), &tree, &rows, &roots),
                classify(other.id(), &tree, &rows, &roots),
                classify(std::process::id(), &tree, &rows, &roots),
            );
            for c in [&mut browser, &mut other] {
                let _ = c.kill();
                let _ = c.wait();
            }
            assert_eq!(kinds, (Some(SessionKind::Browser), Some(SessionKind::Main), Some(SessionKind::Main)));
            assert!(!roots.iter().any(|(pid, _)| *pid == 0 || *pid == std::process::id()));
        }

        #[test]
        fn worker_starts_and_tears_down_cleanly_with_or_without_an_audio_endpoint() {
            let exe = std::env::current_exe().expect("test exe path");
            let worker = Worker::spawn(icon_path_for(&exe)).expect("worker thread spawns");
            let (done_tx, done_rx) = channel();
            std::thread::spawn(move || {
                let _ = done_tx.send(worker.stop_and_join());
            });
            let joined = done_rx.recv_timeout(std::time::Duration::from_secs(10)).expect("worker exits promptly after stop");
            assert!(joined, "worker thread exits without panicking");
        }

        /// v2.4.1: with an audio endpoint, both silent anchors appear in OUR process as "Hivemind Desktop" /
        /// "Hivemind Browser" with their own grouping GUIDs and the standalone icon, never started (state Inactive = 0),
        /// and the worker tears down cleanly. (Windows keeps a released inactive session listed for the rest of the
        /// process's life, which is harmless.) Without any render endpoint there is nothing to anchor (skipped).
        #[test]
        fn silent_anchor_sessions_keep_both_sliders_listed_and_never_start() {
            let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
            let has_endpoint = unsafe {
                CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .and_then(|d| d.GetDefaultAudioEndpoint(eRender, eConsole))
                    .is_ok()
            };
            let dir = std::env::temp_dir().join(format!("hmd_anchor_test_{}", std::process::id()));
            let icon = crate::audio_branding::mixer_icon_path(Some(&dir), &std::env::current_exe().expect("test exe path"));
            let worker = Worker::spawn(icon.clone()).expect("worker spawns");
            let me = std::process::id();
            let want = |kind: SessionKind| (kind.display_name().to_string(), icon.clone(), kind.grouping());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
            let mut found = (false, false);
            while has_endpoint && std::time::Instant::now() < deadline && !(found.0 && found.1) {
                let ours: Vec<_> = all_sessions().into_iter().filter(|s| s.0 == me).collect();
                let has = |kind: SessionKind| ours.iter().any(|s| s.1 == 0 && (s.2.clone(), s.3.clone(), s.4) == want(kind));
                found = (has(SessionKind::Main), has(SessionKind::Browser));
                std::thread::yield_now();
            }
            assert!(worker.stop_and_join());
            let ever_active = all_sessions().into_iter().any(|s| s.0 == me && s.1 == 1);
            let _ = std::fs::remove_dir_all(&dir);
            if com_ok {
                unsafe { CoUninitialize() };
            }
            if !has_endpoint {
                eprintln!("no default render endpoint: anchor check skipped");
                return;
            }
            assert!(icon.ends_with(crate::audio_branding::MIXER_ICON_FILE), "standalone .ico used: {icon}");
            assert_eq!(found, (true, true), "both silent anchors listed (Main, Browser)");
            assert!(!ever_active, "anchors are never started (no Active session, zero audio)");
        }

        /// Every session on every active render endpoint: (pid, state, name, icon, grouping GUID).
        fn all_sessions() -> Vec<(u32, i32, String, String, u128)> {
            let mut out = Vec::new();
            unsafe {
                let Ok(devices) = CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) else { return out };
                let Ok(list) = devices.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else { return out };
                for i in 0..list.GetCount().unwrap_or(0) {
                    let Ok(device) = list.Item(i) else { continue };
                    let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
                    let Ok(sessions) = manager.GetSessionEnumerator() else { continue };
                    for j in 0..sessions.GetCount().unwrap_or(0) {
                        let Ok(session) = sessions.GetSession(j) else { continue };
                        let Ok(c2) = session.cast::<IAudioSessionControl2>() else { continue };
                        out.push((
                            c2.GetProcessId().unwrap_or(0),
                            session.GetState().unwrap_or(AudioSessionState(-1)).0,
                            session.GetDisplayName().map(take).unwrap_or_default(),
                            session.GetIconPath().map(take).unwrap_or_default(),
                            session.GetGroupingParam().map(|g| g.to_u128()).unwrap_or(0),
                        ));
                    }
                }
            }
            out
        }

        /// Live end-to-end check (needs a real audio endpoint; plays SILENCE). The worker has no timer, so a session
        /// created after its first scan can only be branded through `IAudioSessionNotification::OnSessionCreated`;
        /// the Browser variant also proves `note_browser_process` re-brands through a rescan.
        fn live_child_session_is_branded(kind: SessionKind) {
            let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
            let icon = icon_path_for(&std::env::current_exe().expect("test exe path"));
            let worker = Worker::spawn(icon.clone()).expect("worker spawns");
            let wav = std::env::temp_dir().join(format!("hmd_silence_{}_{:?}.wav", std::process::id(), kind));
            let (rate, secs) = (8000u32, 4u32);
            let data_len = rate * 2 * secs;
            let mut bytes = Vec::with_capacity(44 + data_len as usize);
            bytes.extend_from_slice(b"RIFF");
            bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
            bytes.extend_from_slice(b"WAVEfmt ");
            for v in [16u32] { bytes.extend_from_slice(&v.to_le_bytes()); }
            for v in [1u16, 1] { bytes.extend_from_slice(&v.to_le_bytes()); } // PCM, mono
            for v in [rate, rate * 2] { bytes.extend_from_slice(&v.to_le_bytes()); }
            for v in [2u16, 16] { bytes.extend_from_slice(&v.to_le_bytes()); }
            bytes.extend_from_slice(b"data");
            bytes.extend_from_slice(&data_len.to_le_bytes());
            bytes.resize(44 + data_len as usize, 0);
            std::fs::write(&wav, &bytes).expect("write silent wav");
            use std::os::windows::process::CommandExt;
            let mut child = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &format!("(New-Object Media.SoundPlayer '{}').PlaySync()", wav.display())])
                .creation_flags(crate::CREATE_NO_WINDOW)
                .spawn()
                .expect("spawn silent player");
            if kind == SessionKind::Browser {
                note_browser_process(child.id()); // stands in for a Browser tab's WebView2 browser process
                let _ = worker.tx.send(Msg::Rescan); // (the app-wide WORKER gets this from note_browser_process)
            }
            let want = (kind.display_name().to_string(), icon.clone(), kind.grouping());
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
            let (mut seen_at, mut last, mut ok) = (None, None, false);
            while std::time::Instant::now() < deadline {
                if let Some(s) = all_sessions().into_iter().find(|s| s.0 == child.id()) {
                    seen_at.get_or_insert_with(std::time::Instant::now);
                    let got = (s.2, s.3, s.4);
                    ok = got == want;
                    last = Some(got);
                    if ok {
                        break;
                    }
                }
                std::thread::yield_now();
            }
            let branded_after = seen_at.map(|t| t.elapsed());
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(&wav);
            assert!(worker.stop_and_join());
            if com_ok {
                unsafe { CoUninitialize() };
            }
            assert!(seen_at.is_some(), "child audio session appeared (needs an active audio endpoint)");
            assert!(ok, "child session branded {want:?}, last seen {last:?}");
            eprintln!("{kind:?} session branded {:?} after it first appeared: {want:?}", branded_after.unwrap_or_default());
        }

        /// `cargo test live_new_child_session_is_branded -- --ignored --test-threads=1`
        #[test]
        #[ignore]
        fn live_new_child_session_is_branded_main_by_the_session_created_event() {
            live_child_session_is_branded(SessionKind::Main);
        }

        #[test]
        #[ignore]
        fn live_new_child_session_is_branded_browser_after_note_browser_process() {
            live_child_session_is_branded(SessionKind::Browser);
        }

        /// Read-only diagnostic: `cargo test live_dump_audio_sessions -- --ignored --nocapture`. Set `HMD_DUMP_ROOT`
        /// to a running hivemind-desktop.exe PID to mark which sessions belong to that app's process tree.
        #[test]
        #[ignore]
        fn live_dump_audio_sessions() {
            let com_ok = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
            let mut procs: Vec<ProcEntry> = Vec::new();
            let mut names: HashMap<u32, String> = HashMap::new();
            unsafe {
                if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
                    let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
                    if Process32FirstW(snap, &mut e).is_ok() {
                        loop {
                            let n = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
                            names.insert(e.th32ProcessID, String::from_utf16_lossy(&e.szExeFile[..n]));
                            procs.push(ProcEntry { pid: e.th32ProcessID, parent: e.th32ParentProcessID, created: creation_time(e.th32ProcessID) });
                            if Process32NextW(snap, &mut e).is_err() {
                                break;
                            }
                        }
                    }
                    let _ = CloseHandle(snap);
                }
            }
            let root: u32 = std::env::var("HMD_DUMP_ROOT").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
            let tree = if root != 0 { descendants(root, &procs) } else { HashSet::new() };
            let parent: HashMap<u32, u32> = procs.iter().map(|p| (p.pid, p.parent)).collect();
            for (pid, state, name, icon, group) in all_sessions() {
                let pp = parent.get(&pid).copied().unwrap_or(0);
                eprintln!(
                    "pid={pid} exe={} parent={pp}({}) state={state} ours={} name={name:?} icon={icon:?} group={{{:032x}}}",
                    names.get(&pid).map(String::as_str).unwrap_or("?"),
                    names.get(&pp).map(String::as_str).unwrap_or("?"),
                    tree.contains(&pid),
                    group,
                );
            }
            if com_ok {
                unsafe { CoUninitialize() };
            }
        }
    }
}

// ==== Unit tests — pure rules ====
#[cfg(test)]
mod tests {
    use super::*;

    /// v2.4.2 (AUD-08): an anchor that disconnects on the SAME default device is reopened at once (no device switch
    /// or restart needed), with backoff and a cap so a dead audio service never busy-spins.
    #[test]
    fn same_device_anchor_reopens_after_disconnect_with_backoff_and_cap() {
        let mut r = AnchorRecovery::default();
        // first open on device A
        assert_eq!(r.plan("dev-a", 0, 0), AnchorStep::ReopenAll);
        r.note_attempt("dev-a", 0);
        assert_eq!(r.plan("dev-a", 2, 10), AnchorStep::Keep, "both anchors open on the same device");
        // an anchor disconnects (audio service restart) on the SAME device: reopen the missing slot right away
        r.reset(); // healthy for a while / Rescan
        assert_eq!(r.plan("dev-a", 1, 100), AnchorStep::ReopenMissing);
        r.note_attempt("dev-a", 100);
        // it dies again at once: backoff defers, then allows the next attempt
        assert_eq!(r.plan("dev-a", 1, 150), AnchorStep::Defer);
        assert_eq!(r.plan("dev-a", 1, 100 + AnchorRecovery::backoff_ms(1)), AnchorStep::ReopenMissing);
        // a dead service: capped, never spins
        let mut t = 100;
        for _ in 1..ANCHOR_REOPEN_MAX_ATTEMPTS {
            t += ANCHOR_REOPEN_MAX_BACKOFF_MS;
            assert_eq!(r.plan("dev-a", 0, t), AnchorStep::ReopenMissing);
            r.note_attempt("dev-a", t);
        }
        assert_eq!(r.plan("dev-a", 0, t + 1), AnchorStep::GiveUp);
        // a device event resets the attempts
        r.reset();
        assert_eq!(r.plan("dev-a", 0, t + 2), AnchorStep::ReopenMissing);
        // anchors that stayed up long enough count as healthy again
        r.note_attempt("dev-a", t + 2);
        assert_eq!(r.plan("dev-a", 1, t + 2 + ANCHOR_REOPEN_HEALTHY_MS), AnchorStep::ReopenMissing);
        // a new default device always reopens everything there
        assert_eq!(r.plan("dev-b", 2, t + 3), AnchorStep::ReopenAll);
        assert_eq!(AnchorRecovery::backoff_ms(0), 0);
        assert_eq!(AnchorRecovery::backoff_ms(40), ANCHOR_REOPEN_MAX_BACKOFF_MS);
    }

    fn p(pid: u32, parent: u32, created: u64) -> ProcEntry {
        ProcEntry { pid, parent, created }
    }

    fn rows(procs: &[ProcEntry]) -> HashMap<u32, ProcEntry> {
        procs.iter().map(|p| (p.pid, *p)).collect()
    }

    #[test]
    fn icon_path_points_at_the_running_exe_icon_index_0() {
        let exe = std::path::Path::new(r"C:\Program Files\Hivemind Desktop\hivemind-desktop.exe");
        assert_eq!(icon_path_for(exe), r"C:\Program Files\Hivemind Desktop\hivemind-desktop.exe,0");
        let verbatim = std::path::Path::new(r"\\?\C:\Program Files\Hivemind Desktop\hivemind-desktop.exe");
        assert_eq!(icon_path_for(verbatim), r"C:\Program Files\Hivemind Desktop\hivemind-desktop.exe,0", "no verbatim prefix");
    }

    #[test]
    fn strip_verbatim_prefix_cleans_local_and_unc_paths_only() {
        assert_eq!(strip_verbatim_prefix(r"\\?\C:\a\b.ico"), r"C:\a\b.ico");
        assert_eq!(strip_verbatim_prefix(r"\\?\UNC\srv\share\b.ico"), r"\\srv\share\b.ico");
        assert_eq!(strip_verbatim_prefix(r"C:\a\b.ico"), r"C:\a\b.ico");
        assert_eq!(strip_verbatim_prefix(r"\\srv\share\b.ico"), r"\\srv\share\b.ico");
    }

    #[test]
    fn mixer_icon_is_a_real_standalone_ico_written_once_atomically() {
        assert!(MIXER_ICON.len() > 22 && MIXER_ICON[..4] == [0, 0, 1, 0], "embedded bytes are an ICO (reserved 0, type 1)");
        let dir = std::env::temp_dir().join(format!("hmd_mixer_icon_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let exe = std::path::Path::new(r"C:\x\hivemind-desktop.exe");
        let first = mixer_icon_path(Some(&dir), exe);
        let file = dir.join(MIXER_ICON_FILE);
        assert_eq!(first, file.display().to_string());
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(MIXER_ICON));
        let stamp = std::fs::metadata(&file).and_then(|m| m.modified()).ok();
        assert_eq!(mixer_icon_path(Some(&dir), exe), first, "reused");
        assert_eq!(std::fs::metadata(&file).and_then(|m| m.modified()).ok(), stamp, "identical file is not rewritten");
        std::fs::write(&file, b"stale").ok();
        assert_eq!(mixer_icon_path(Some(&dir), exe), first);
        assert_eq!(std::fs::read(&file).ok().as_deref(), Some(MIXER_ICON), "a stale icon is replaced");
        let leftovers = std::fs::read_dir(&dir).map(|r| r.filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).count()).unwrap_or(0);
        assert_eq!(leftovers, 0, "no temp files left behind");
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(mixer_icon_path(None, exe), r"C:\x\hivemind-desktop.exe,0", "falls back to the cleaned exe icon");
    }

    #[test]
    fn both_anchor_sliders_are_main_and_browser_with_distinct_session_guids() {
        assert_eq!(ANCHOR_KINDS, [SessionKind::Main, SessionKind::Browser]);
        assert_ne!(ANCHOR_KINDS[0].grouping(), ANCHOR_KINDS[1].grouping());
    }

    #[test]
    fn main_and_browser_sliders_have_fixed_distinct_names_and_grouping_guids() {
        assert_eq!(AUDIO_SESSION_NAME, "Hivemind Desktop");
        assert_eq!(BROWSER_SESSION_NAME, "Hivemind Browser");
        assert_eq!(SessionKind::Main.display_name(), "Hivemind Desktop");
        assert_eq!(SessionKind::Browser.display_name(), "Hivemind Browser");
        assert_eq!(SessionKind::Main.grouping(), MAIN_GROUP);
        assert_eq!(SessionKind::Browser.grouping(), BROWSER_GROUP);
        assert_ne!(MAIN_GROUP, BROWSER_GROUP, "main and Browser audio must be separate sliders");
        assert!(MAIN_GROUP != 0 && BROWSER_GROUP != 0, "GUID_NULL would mean 'no grouping'");
        // Pinned values: changing a GUID silently splits a user's saved slider from the new one.
        assert_eq!(MAIN_GROUP, 0x9b3f6c2e_51d4_4a8e_b7c1_6e2d0f4a8c11);
        assert_eq!(BROWSER_GROUP, 0xd27a8e41_3c6b_4f95_a0e8_17b5c9d2e3f4);
    }

    #[test]
    fn descendants_walk_webview2_tree_in_any_snapshot_order() {
        // host 100 -> two WebView2 browser processes -> gpu / renderer / audio-service children; listed out of order.
        let procs = [
            p(301, 201, 30), // audio service of the Browser-tab environment (spawned late, lazily)
            p(201, 100, 20), // Browser-tab WebView2 browser process
            p(200, 100, 11), // main WebView2 browser process
            p(300, 200, 12), // main audio service
            p(100, 50, 10),  // our host
            p(50, 1, 5),     // our parent (explorer) - never included
            p(900, 901, 40), // unrelated WebView2 host
            p(902, 900, 41), // unrelated app's msedgewebview2 audio service
        ];
        let tree = descendants(100, &procs);
        assert_eq!(tree, HashSet::from([100, 200, 201, 300, 301]));
    }

    #[test]
    fn descendants_reject_stale_parent_links_from_recycled_pids() {
        // 400 was started (t=5) by a process that has since exited; its PID 200 was then recycled by our WebView2
        // browser process (t=20). 400 is older than its "parent", so it is not ours.
        let procs = [p(100, 50, 10), p(200, 100, 20), p(400, 200, 5), p(401, 400, 6)];
        assert_eq!(descendants(100, &procs), HashSet::from([100, 200]));
    }

    #[test]
    fn descendants_fall_back_to_parent_link_when_times_are_unknown_and_survive_cycles() {
        let procs = [p(100, 50, 0), p(200, 100, 0), p(300, 200, 0), p(0, 0, 0), p(7, 7, 0), p(8, 9, 0), p(9, 8, 0)];
        assert_eq!(descendants(100, &procs), HashSet::from([100, 200, 300]));
        assert_eq!(descendants(100, &[]), HashSet::from([100]), "empty snapshot still yields our own PID");
    }

    #[test]
    fn only_our_real_processes_are_branded() {
        let tree = HashSet::from([100, 300]);
        assert!(session_is_ours(300, &tree));
        assert!(!session_is_ours(0, &tree), "System Sounds session (PID 0) is never touched");
        assert!(!session_is_ours(902, &tree), "another app's WebView2 audio is never touched");
    }

    /// host 100; main env browser 200 -> audio 300; Browser env browser 201 -> utility 251 -> audio 301;
    /// backend 150 (voice); foreign WebView2 900 -> audio 902.
    fn split_tree() -> (Vec<ProcEntry>, HashSet<u32>) {
        let procs = vec![
            p(100, 50, 10),
            p(150, 100, 11),
            p(200, 100, 12),
            p(300, 200, 13),
            p(201, 100, 20),
            p(251, 201, 21),
            p(301, 251, 22),
            p(900, 901, 30),
            p(902, 900, 31),
        ];
        let tree = descendants(100, &procs);
        (procs, tree)
    }

    #[test]
    fn classify_splits_main_and_browser_environments_by_their_webview2_browser_process() {
        let (procs, tree) = split_tree();
        let rows = rows(&procs);
        let roots = HashSet::from([(201, 20)]);
        assert_eq!(classify(301, &tree, &rows, &roots), Some(SessionKind::Browser), "Browser audio service (grandchild)");
        assert_eq!(classify(251, &tree, &rows, &roots), Some(SessionKind::Browser), "any Browser-env child");
        assert_eq!(classify(201, &tree, &rows, &roots), Some(SessionKind::Browser), "the Browser root itself");
        assert_eq!(classify(300, &tree, &rows, &roots), Some(SessionKind::Main), "main app audio service");
        assert_eq!(classify(150, &tree, &rows, &roots), Some(SessionKind::Main), "backend voice audio");
        assert_eq!(classify(100, &tree, &rows, &roots), Some(SessionKind::Main), "the host itself");
        assert_eq!(classify(902, &tree, &rows, &roots), None, "another app's WebView2 is never touched");
        assert_eq!(classify(0, &tree, &rows, &roots), None, "System Sounds is never touched");
    }

    #[test]
    fn classify_defaults_to_main_until_the_browser_process_is_reported() {
        let (procs, tree) = split_tree();
        let rows = rows(&procs);
        assert_eq!(classify(301, &tree, &rows, &HashSet::new()), Some(SessionKind::Main));
        assert_eq!(classify(301, &tree, &rows, &HashSet::from([(201, 20)])), Some(SessionKind::Browser));
    }

    #[test]
    fn classify_ignores_a_stale_browser_root_whose_pid_was_recycled() {
        // The old Browser browser process (pid 200, created t=1) exited; pid 200 now belongs to the MAIN env (t=12).
        let (procs, tree) = split_tree();
        let rows = rows(&procs);
        let stale = HashSet::from([(200, 1)]);
        assert_eq!(classify(300, &tree, &rows, &stale), Some(SessionKind::Main));
        assert_eq!(classify(301, &tree, &rows, &stale), Some(SessionKind::Main));
    }

    #[test]
    fn classify_survives_parent_cycles_and_missing_rows() {
        let tree = HashSet::from([100, 7, 8]);
        let rows = rows(&[p(7, 8, 0), p(8, 7, 0)]);
        assert_eq!(classify(7, &tree, &rows, &HashSet::from([(999, 0)])), Some(SessionKind::Main));
        assert_eq!(classify(100, &tree, &HashMap::new(), &HashSet::new()), Some(SessionKind::Main));
    }

    #[test]
    fn brand_plan_writes_only_what_differs() {
        let icon = r"C:\x\hivemind-desktop.exe,0";
        let all = BrandPlan { set_name: true, set_icon: true, set_group: true };
        let none = BrandPlan { set_name: false, set_icon: false, set_group: false };
        assert_eq!(brand_plan(SessionKind::Main, "", "", 0, icon), all, "fresh msedgewebview2 session");
        assert_eq!(brand_plan(SessionKind::Main, AUDIO_SESSION_NAME, icon, MAIN_GROUP, icon), none);
        assert_eq!(brand_plan(SessionKind::Browser, BROWSER_SESSION_NAME, icon, BROWSER_GROUP, icon), none);
        assert_eq!(
            brand_plan(SessionKind::Main, AUDIO_SESSION_NAME, icon, 0, icon),
            BrandPlan { set_name: false, set_icon: false, set_group: true },
            "v2.1.5 branding (name + icon, no group) gets its grouping GUID",
        );
        assert_eq!(
            brand_plan(SessionKind::Browser, AUDIO_SESSION_NAME, icon, MAIN_GROUP, icon),
            BrandPlan { set_name: true, set_icon: false, set_group: true },
            "a session first branded Main moves to the Browser slider once its process is reported",
        );
        assert_eq!(
            brand_plan(SessionKind::Main, AUDIO_SESSION_NAME, r"C:\Edge\msedgewebview2.exe,0", MAIN_GROUP, icon),
            BrandPlan { set_name: false, set_icon: true, set_group: false },
            "the Edge icon is always replaced",
        );
    }
}
