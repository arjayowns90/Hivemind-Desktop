//! v1.3.30 seamless single-splash update handoff (Windows).
//!
//! The splash process that downloaded an update never closes and reopens its splash:
//!  1. it stops its Node server (frees the port + the server's hold on the install folder);
//!  2. re-verifies the staged installer's SHA-256 (the server verified it too, this closes the gap in between);
//!  3. renames its own running exe aside to `<exe>.<pid>.old` (Windows allows renaming a running image, not replacing it);
//!  4. runs the installer silently with `/S /HMDHANDOFF` (the NSIS template then skips its Restart Manager
//!     "close the running app" step, which would otherwise force-kill this still-open splash);
//!  5. releases the single-instance mutex and starts the new exe with `--seamless-handoff <token> <old pid>`;
//!  6. waits (condition-based, bounded) on named events `...-ready` / `...-failed` and on the child process handle.
//! The new instance creates no splash, boots its server, loads `main` cloaked and signals `ready` once it painted;
//! the old splash then fills 5/5, fades and exits while the new window is revealed. Leftover `*.old` files are deleted
//! on every later launch. v2.5.1: an installer that fails (any exit code but 0) or leaves a missing / partial exe, and a
//! new version that dies twice before it is ready, are rolled back to the old exe. Every failure path ends either in the old version continuing its normal boot, in the new
//! version opening on its own, or in a clear error with a Quit button - never an endless splash.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};

/// Command-line flag of the new instance started by the handoff.
pub const HANDOFF_FLAG: &str = "--seamless-handoff";
/// NSIS switch: the caller already renamed the running exe aside, so the installer must not kill it.
pub const INSTALLER_HANDOFF_SWITCH: &str = "/HMDHANDOFF";
/// The old splash's webview_args(), so the new instance can tell whether it may share the WebView2 browser process.
pub const HANDOFF_ARGS_ENV: &str = "HIVEMIND_HANDOFF_WEBVIEW_ARGS";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffArgs {
    pub token: String,
    pub old_pid: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Ready,
    Failed,
}

/// What ended the old splash's wait for the new instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HandoffOutcome {
    Ready,
    Failed,
    ChildExited,
    TimedOut,
}

/// How often the new version is started before we roll back: the first launch plus one clean relaunch.
pub const HANDOFF_ATTEMPTS: u32 = 2;

/// What to do once the silent installer returned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AfterInstall {
    /// The installer succeeded and a complete new exe sits at the install path: start it in handoff mode.
    Handoff,
    /// The install failed or left no usable exe: put our own exe back and continue booting the current version.
    RestoreAndContinue,
}

/// A handoff token: 16 - 64 lowercase hex chars (random_token() makes 64).
pub fn valid_token(t: &str) -> bool {
    (16..=64).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `app.exe --seamless-handoff <token> <old pid>` -> Some(args). Anything malformed is None (a normal launch).
pub fn parse_handoff_args(args: &[OsString]) -> Option<HandoffArgs> {
    let i = args.iter().position(|a| a.to_str() == Some(HANDOFF_FLAG))?;
    let token = args.get(i + 1)?.to_str()?.to_string();
    let old_pid: u32 = args.get(i + 2)?.to_str()?.parse().ok()?;
    (valid_token(&token) && old_pid > 0).then_some(HandoffArgs { token, old_pid })
}

/// The arguments the old splash passes to the new exe (inverse of parse_handoff_args).
pub fn handoff_cli_args(token: &str, old_pid: u32) -> Vec<String> {
    vec![HANDOFF_FLAG.to_string(), token.to_string(), old_pid.to_string()]
}

/// Session-local named event of one handoff.
pub fn event_name(token: &str, signal: Signal) -> String {
    let kind = match signal {
        Signal::Ready => "ready",
        Signal::Failed => "failed",
    };
    format!(r"Local\HivemindDesktopHandoff-{token}-{kind}")
}

/// `C:\...\hivemind-desktop.exe` -> `C:\...\hivemind-desktop.exe.<pid>.old` (same folder, so the rename never copies).
pub fn aside_path(exe: &Path, pid: u32) -> PathBuf {
    let name = exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "hivemind-desktop.exe".into());
    exe.with_file_name(format!("{name}.{pid}.old"))
}

/// True for a leftover `<exe name>.old` or `<exe name>.<digits>.old` (case-insensitive). Nothing else ever matches.
pub fn is_leftover_aside(file_name: &str, exe_name: &str) -> bool {
    let f = file_name.to_ascii_lowercase();
    let prefix = format!("{}.", exe_name.to_ascii_lowercase());
    let Some(rest) = f.strip_prefix(&prefix) else { return false };
    let Some(mid) = rest.strip_suffix("old") else { return false };
    mid.is_empty() || (mid.len() >= 2 && mid.ends_with('.') && mid[..mid.len() - 1].bytes().all(|b| b.is_ascii_digit()))
}

/// Delete leftover renamed exes next to `exe` (a still-running old splash keeps its file locked: skipped, retried on the
/// next launch). Returns how many were removed.
pub fn cleanup_leftovers(exe: &Path) -> usize {
    let (Some(dir), Some(name)) = (exe.parent(), exe.file_name().and_then(|n| n.to_str())) else { return 0 };
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    let mut removed = 0;
    for e in entries.flatten() {
        let Some(fname) = e.file_name().to_str().map(str::to_string) else { continue };
        if is_leftover_aside(&fname, name) && e.file_type().map(|t| t.is_file()).unwrap_or(false) && std::fs::remove_file(e.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Rename the running exe aside. A stale file with the same aside name (pid reuse) is removed first.
pub fn rename_aside(exe: &Path, pid: u32) -> io::Result<PathBuf> {
    let aside = aside_path(exe, pid);
    if aside.exists() {
        std::fs::remove_file(&aside)?;
    }
    std::fs::rename(exe, &aside)?;
    Ok(aside)
}

/// After the installer: exit code 0 AND a complete new exe -> hand off; anything else (a non-zero code, a timeout / kill
/// = None, a missing or partial exe) -> put ours back and continue.
pub fn plan_after_install(exit_code: Option<i32>, replacement_ok: bool) -> AfterInstall {
    if exit_code == Some(0) && replacement_ok {
        AfterInstall::Handoff
    } else {
        AfterInstall::RestoreAndContinue
    }
}

/// Is `exe` a complete Windows executable? Checks the MZ / PE signatures and that every section's bytes are really in
/// the file, so an empty, truncated or half-written replacement never passes.
pub fn replacement_exe_ok(exe: &Path) -> bool {
    pe_is_complete(exe).unwrap_or(false)
}

fn pe_is_complete(exe: &Path) -> io::Result<bool> {
    use std::io::{Read, Seek, SeekFrom};
    let u16_at = |b: &[u8], i: usize| u16::from_le_bytes([b[i], b[i + 1]]);
    let u32_at = |b: &[u8], i: usize| u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    let mut f = std::fs::File::open(exe)?;
    let meta = f.metadata()?;
    if !meta.is_file() {
        return Ok(false);
    }
    let mut dos = [0u8; 64];
    f.read_exact(&mut dos)?;
    if &dos[..2] != b"MZ" {
        return Ok(false);
    }
    let pe_at = u64::from(u32_at(&dos, 0x3c));
    f.seek(SeekFrom::Start(pe_at))?;
    let mut coff = [0u8; 24]; // "PE\0\0" + COFF header
    f.read_exact(&mut coff)?;
    let sections = usize::from(u16_at(&coff, 6));
    if &coff[..4] != b"PE\0\0" || sections == 0 {
        return Ok(false);
    }
    f.seek(SeekFrom::Start(pe_at + 24 + u64::from(u16_at(&coff, 20))))?;
    let mut table = vec![0u8; sections * 40];
    f.read_exact(&mut table)?;
    let end = table.chunks_exact(40).map(|s| u64::from(u32_at(s, 16)) + u64::from(u32_at(s, 20))).max().unwrap_or(0);
    Ok(end > 0 && end <= meta.len())
}

/// A virus scanner or a process that just died can hold an exe for a moment: a few short retries, then the real error.
fn retry_io<T>(mut f: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..10 {
        if let Ok(v) = f() {
            return Ok(v);
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    f()
}

/// Move a failed replacement away from `exe` so `restore_aside` can put ours back. Does nothing (Ok(false)) unless our
/// own exe still waits at `aside`: the only copy is never touched. The file is renamed to a free `<exe>.<n>.old` name
/// (works even while it is locked for deletion; `cleanup_leftovers` sweeps it later), then deleted when possible.
pub fn quarantine_partial(exe: &Path, aside: &Path) -> io::Result<bool> {
    if !aside.is_file() || !exe.exists() {
        return Ok(false);
    }
    let parked = (1u32..).map(|n| aside_path(exe, n)).find(|p| !p.exists()).ok_or_else(|| io::Error::other("no free name"))?;
    retry_io(|| std::fs::rename(exe, &parked))?;
    let _ = std::fs::remove_file(&parked);
    Ok(true)
}

/// Put our renamed exe back once nothing sits at `exe` any more. Ok(true) = restored (copied when it cannot be moved).
pub fn restore_aside(exe: &Path, aside: &Path) -> io::Result<bool> {
    if exe.exists() || !aside.exists() {
        return Ok(false);
    }
    retry_io(|| std::fs::rename(aside, exe)).or_else(|_| std::fs::copy(aside, exe).map(|_| ()))?;
    Ok(true)
}

/// The server's staged installer must be a real `.exe` file inside `<data dir>/updates` (no other path is ever run).
pub fn staged_installer_ok(installer: &Path, updates_root: &Path) -> bool {
    let ext_ok = installer.extension().map(|e| e.eq_ignore_ascii_case("exe")).unwrap_or(false);
    let (Ok(inst), Ok(root)) = (installer.canonicalize(), updates_root.canonicalize()) else { return false };
    ext_ok && inst.is_file() && inst.starts_with(&root) && inst != root
}

/// Lowercase hex SHA-256 of a file.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Constant-shape checksum compare: both must be 64 hex chars and equal ignoring case.
pub fn sha256_matches(actual: &str, expected: &str) -> bool {
    let ok = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit());
    ok(actual) && ok(expected) && actual.eq_ignore_ascii_case(expected)
}

/// May the new instance create its WebView2 next to the still-open old splash? Only with byte-identical browser args
/// (one shared browser process per user-data folder; mismatched args fail with 0x8007139F). Unknown -> assume equal.
pub fn webview_args_match(parent: Option<&str>, mine: &str) -> bool {
    parent.map(|p| p == mine).unwrap_or(true)
}

// ------------------------------------------------------------------------------------------------ Win32 side

#[cfg(windows)]
mod win {
    use super::{event_name, HandoffOutcome, Signal};
    use std::os::windows::io::AsRawHandle;
    use std::time::Duration;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::{
        CreateEventW, OpenEventW, OpenProcess, SetEvent, WaitForMultipleObjects, WaitForSingleObject, EVENT_MODIFY_STATE, PROCESS_SYNCHRONIZE,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn ms(d: Duration) -> u32 {
        d.as_millis().min(u128::from(u32::MAX - 1)) as u32
    }

    /// The two manual-reset events the old splash waits on (closed on drop).
    pub struct HandoffEvents {
        ready: HANDLE,
        failed: HANDLE,
    }

    impl HandoffEvents {
        pub fn create(token: &str) -> std::io::Result<Self> {
            let mk = |sig| {
                let name = wide(&event_name(token, sig));
                // SAFETY: NUL-terminated UTF-16 name that outlives the call; default security, manual reset, unsignaled.
                unsafe { CreateEventW(None, true, false, PCWSTR(name.as_ptr())) }.map_err(|e| std::io::Error::other(e.to_string()))
            };
            let ready = mk(Signal::Ready)?;
            match mk(Signal::Failed) {
                Ok(failed) => Ok(Self { ready, failed }),
                Err(e) => {
                    // SAFETY: `ready` was just created by us and is closed exactly once.
                    unsafe {
                        let _ = CloseHandle(ready);
                    }
                    Err(e)
                }
            }
        }

        /// One bounded wait slice on ready / failed / child exit. None = the slice ran out (caller updates the bar).
        pub fn wait(&self, child: &std::process::Child, slice: Duration) -> Option<HandoffOutcome> {
            let handles = [self.ready, self.failed, HANDLE(child.as_raw_handle())];
            // SAFETY: all three handles stay valid for the call (events owned by self, child handle owned by `child`).
            let r = unsafe { WaitForMultipleObjects(&handles, false, ms(slice)) };
            match r.0.wrapping_sub(WAIT_OBJECT_0.0) {
                0 => Some(HandoffOutcome::Ready),
                1 => Some(HandoffOutcome::Failed),
                2 => Some(HandoffOutcome::ChildExited),
                _ if r == WAIT_TIMEOUT => None,
                _ => Some(HandoffOutcome::ChildExited), // WAIT_FAILED: treat as a dead child -> fallback path
            }
        }
    }

    impl Drop for HandoffEvents {
        fn drop(&mut self) {
            // SAFETY: both handles were created by `create` and are closed exactly once here.
            unsafe {
                let _ = CloseHandle(self.ready);
                let _ = CloseHandle(self.failed);
            }
        }
    }

    /// New instance -> old splash. false when the old splash is already gone (nothing to tell).
    pub fn signal(token: &str, sig: Signal) -> bool {
        let name = wide(&event_name(token, sig));
        // SAFETY: NUL-terminated name outlives the call; the opened handle is closed right after SetEvent.
        unsafe {
            let Ok(h) = OpenEventW(EVENT_MODIFY_STATE, false, PCWSTR(name.as_ptr())) else { return false };
            let ok = SetEvent(h).is_ok();
            let _ = CloseHandle(h);
            ok
        }
    }

    /// One bounded wait slice for a child process (the installer). true = it exited.
    pub fn wait_child(child: &std::process::Child, slice: Duration) -> bool {
        // SAFETY: the handle is owned by `child`, which outlives the call.
        unsafe { WaitForSingleObject(HANDLE(child.as_raw_handle()), ms(slice)) == WAIT_OBJECT_0 }
    }

    /// Wait (bounded) until process `pid` has exited. true = gone (or never existed).
    pub fn wait_pid_exit(pid: u32, timeout: Duration) -> bool {
        // SAFETY: SYNCHRONIZE-only handle, waited on once and closed.
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) else { return true };
            let done = WaitForSingleObject(h, ms(timeout)) == WAIT_OBJECT_0;
            let _ = CloseHandle(h);
            done
        }
    }

    /// The old splash owns the foreground: let the new instance take it when its window opens.
    pub fn allow_foreground(pid: u32) {
        // SAFETY: plain Win32 call with a process id.
        let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(pid) };
    }
}

#[cfg(windows)]
pub use win::{allow_foreground, signal, wait_child, wait_pid_exit, HandoffEvents};

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(a: &[&str]) -> Vec<OsString> {
        a.iter().map(OsString::from).collect()
    }
    const TOK: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn handoff_flag_round_trips_and_rejects_junk() {
        let mut a = vec!["app.exe".to_string()];
        a.extend(handoff_cli_args(TOK, 4242));
        let a: Vec<&str> = a.iter().map(String::as_str).collect();
        assert_eq!(parse_handoff_args(&argv(&a)), Some(HandoffArgs { token: TOK.into(), old_pid: 4242 }));
        assert_eq!(parse_handoff_args(&argv(&["app.exe"])), None, "normal launch");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG])), None, "missing token");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG, TOK])), None, "missing pid");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG, TOK, "0"])), None, "pid 0");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG, TOK, "-5"])), None);
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG, "ABCDEF0123456789", "7"])), None, "uppercase token");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG, "abc", "7"])), None, "short token");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", HANDOFF_FLAG, r"..\evil\0123456789", "7"])), None, "path chars");
        assert_eq!(parse_handoff_args(&argv(&["app.exe", "--seamless-handoffx", TOK, "7"])), None, "exact flag only");
    }

    #[test]
    fn event_names_are_session_local_and_distinct() {
        let r = event_name(TOK, Signal::Ready);
        let f = event_name(TOK, Signal::Failed);
        assert!(r.starts_with(r"Local\HivemindDesktopHandoff-") && f.starts_with(r"Local\"));
        assert_ne!(r, f);
        assert!(r.ends_with("-ready") && f.ends_with("-failed"));
        assert_ne!(event_name("aaaaaaaaaaaaaaaa", Signal::Ready), event_name("bbbbbbbbbbbbbbbb", Signal::Ready));
    }

    #[test]
    fn aside_name_stays_in_the_same_folder_and_is_recognised_by_cleanup() {
        let exe_buf = std::env::temp_dir().join("Hivemind Desktop").join("hivemind-desktop.exe");
        let exe = exe_buf.as_path();
        let a = aside_path(exe, 1234);
        assert_eq!(a.parent(), exe.parent());
        assert_eq!(a.file_name().unwrap().to_str().unwrap(), "hivemind-desktop.exe.1234.old");
        assert!(is_leftover_aside("hivemind-desktop.exe.1234.old", "hivemind-desktop.exe"));
        assert!(is_leftover_aside("HIVEMIND-DESKTOP.EXE.OLD", "hivemind-desktop.exe"));
        for keep in ["hivemind-desktop.exe", "hivemind-desktop.exe.old.txt", "hivemind-desktop.exe.12a.old", "other.exe.1.old", "hivemind-desktop.exe..old", "uninstall.exe", "hivemind-desktop.exeold"] {
            assert!(!is_leftover_aside(keep, "hivemind-desktop.exe"), "{keep} must never be deleted");
        }
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hmd-handoff-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// The smallest file our check accepts: DOS header, PE header without optional header, one 32-byte section.
    fn tiny_pe() -> Vec<u8> {
        let mut b = vec![0u8; 160];
        b[..2].copy_from_slice(b"MZ");
        b[0x3c] = 64;
        b[64..68].copy_from_slice(b"PE\0\0");
        b[70] = 1; // one section
        b[88 + 16] = 32; // SizeOfRawData
        b[88 + 20] = 128; // PointerToRawData
        b
    }

    #[test]
    fn only_exit_code_zero_with_a_complete_exe_hands_off() {
        assert_eq!(plan_after_install(Some(0), true), AfterInstall::Handoff);
        for (code, ok) in [(Some(0), false), (Some(1), true), (Some(2), true), (Some(-1), true), (None, true), (None, false)] {
            assert_eq!(plan_after_install(code, ok), AfterInstall::RestoreAndContinue, "{code:?} {ok}");
        }
        let d = tmp_dir("pe");
        let exe = d.join("hivemind-desktop.exe");
        let check = |bytes: &[u8]| {
            std::fs::write(&exe, bytes).unwrap();
            replacement_exe_ok(&exe)
        };
        let good = tiny_pe();
        assert!(check(&good));
        for cut in [0, 1, 63, 70, 100, 127, 159] {
            assert!(!check(&good[..cut]), "truncated to {cut} bytes");
        }
        assert!(!check(&[b"XX", &good[2..]].concat()), "no MZ");
        let mut bad = good.clone();
        bad[64] = b'X';
        assert!(!check(&bad), "no PE signature");
        let mut far = good;
        far[0x3c..0x40].copy_from_slice(&u32::MAX.to_le_bytes());
        assert!(!check(&far), "PE offset past the end");
        assert!(!replacement_exe_ok(&d), "a folder");
        assert!(!replacement_exe_ok(&d.join("missing.exe")));
        #[cfg(windows)]
        assert!(replacement_exe_ok(&std::env::current_exe().unwrap()), "a real executable passes");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_partial_replacement_is_moved_away_and_ours_comes_back() {
        let d = tmp_dir("rollback");
        let exe = d.join("hivemind-desktop.exe");
        std::fs::write(&exe, b"old").unwrap();
        assert!(!quarantine_partial(&exe, &aside_path(&exe, 99)).unwrap(), "no aside: the only exe is never touched");
        assert!(exe.exists());
        let aside = rename_aside(&exe, 99).unwrap();
        std::fs::write(&exe, &tiny_pe()[..100]).unwrap();
        assert_eq!(plan_after_install(Some(0), replacement_exe_ok(&exe)), AfterInstall::RestoreAndContinue);
        assert!(!restore_aside(&exe, &aside).unwrap(), "blocked while the partial exe is in the way");
        assert!(quarantine_partial(&exe, &aside).unwrap());
        assert!(restore_aside(&exe, &aside).unwrap());
        assert_eq!(std::fs::read(&exe).unwrap(), b"old");
        assert!(!aside.exists());
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1, "the partial exe is gone");
        // nothing was placed at all
        let aside = rename_aside(&exe, 99).unwrap();
        assert!(!quarantine_partial(&exe, &aside).unwrap());
        assert!(restore_aside(&exe, &aside).unwrap());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn rename_restore_and_cleanup_on_real_files() {
        let d = tmp_dir("files");
        let exe = d.join("hivemind-desktop.exe");
        std::fs::write(&exe, b"old").unwrap();
        std::fs::write(d.join("hivemind-desktop.exe.99.old"), b"stale").unwrap(); // same pid reuse: replaced
        std::fs::write(d.join("notes.txt"), b"keep").unwrap();
        let aside = rename_aside(&exe, 99).unwrap();
        assert!(!exe.exists() && std::fs::read(&aside).unwrap() == b"old");
        // installer placed nothing -> restore ours
        assert_eq!(plan_after_install(Some(0), replacement_exe_ok(&exe)), AfterInstall::RestoreAndContinue);
        assert!(restore_aside(&exe, &aside).unwrap());
        assert!(exe.exists() && !aside.exists());
        // installer placed a new exe -> keep it, hand off, never overwrite it with the old one
        let aside = rename_aside(&exe, 99).unwrap();
        let new = tiny_pe();
        std::fs::write(&exe, &new).unwrap();
        assert_eq!(plan_after_install(Some(0), replacement_exe_ok(&exe)), AfterInstall::Handoff);
        assert!(!restore_aside(&exe, &aside).unwrap());
        assert_eq!(std::fs::read(&exe).unwrap(), new);
        std::fs::write(d.join("hivemind-desktop.exe.old"), b"x").unwrap();
        assert_eq!(cleanup_leftovers(&exe), 2, "both leftover asides removed");
        assert!(exe.exists() && d.join("notes.txt").exists(), "nothing else touched");
        assert_eq!(cleanup_leftovers(&exe), 0);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn staged_installer_must_live_in_the_updates_folder_and_match_its_checksum() {
        let d = tmp_dir("staged");
        let root = d.join("updates");
        let stage = root.join("upd-9.9.9-x");
        std::fs::create_dir_all(&stage).unwrap();
        let inst = stage.join("hivemind-update-9.9.9.exe");
        std::fs::write(&inst, b"abc").unwrap();
        let outside = d.join("evil.exe");
        std::fs::write(&outside, b"abc").unwrap();
        let txt = stage.join("x.txt");
        std::fs::write(&txt, b"abc").unwrap();
        assert!(staged_installer_ok(&inst, &root));
        assert!(!staged_installer_ok(&outside, &root), "outside the updates folder");
        assert!(!staged_installer_ok(&stage.join("..").join("..").join("evil.exe"), &root), "dot-dot escape");
        assert!(!staged_installer_ok(&txt, &root), "not an exe");
        assert!(!staged_installer_ok(&stage.join("missing.exe"), &root), "missing file");
        let sum = sha256_file(&inst).unwrap();
        assert_eq!(sum, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256(\"abc\")");
        assert!(sha256_matches(&sum, &sum.to_uppercase()));
        assert!(!sha256_matches(&sum, ""));
        assert!(!sha256_matches("", ""), "an empty checksum never matches");
        assert!(!sha256_matches(&sum, &"0".repeat(64)));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn webview_args_must_be_identical_to_share_the_browser_process() {
        assert!(webview_args_match(None, "--a"));
        assert!(webview_args_match(Some("--a"), "--a"));
        assert!(!webview_args_match(Some("--a --disable-gpu-compositing"), "--a"));
    }

    #[cfg(windows)]
    #[test]
    fn ready_signal_crosses_the_named_event_and_unknown_tokens_are_harmless() {
        use std::time::Duration;
        let tok = "feedfacefeedface";
        let ev = HandoffEvents::create(tok).unwrap();
        use std::os::windows::process::CommandExt;
        // a long-lived child that is not going anywhere during the test (hidden like every app launch, docs/FIX_REGISTRY.md PROC-002)
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "pause"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .creation_flags(crate::CREATE_NO_WINDOW)
            .spawn()
            .unwrap();
        assert_eq!(ev.wait(&child, Duration::from_millis(20)), None, "nothing signalled yet: the slice times out");
        assert!(signal(tok, Signal::Ready));
        assert_eq!(ev.wait(&child, Duration::from_millis(2000)), Some(HandoffOutcome::Ready));
        assert!(!signal("0000000000000000", Signal::Ready), "no listener for an unknown token");
        let _ = child.kill();
        let _ = child.wait();
        let ev2 = HandoffEvents::create("deadbeefdeadbeef").unwrap();
        assert_eq!(ev2.wait(&child, Duration::from_millis(2000)), Some(HandoffOutcome::ChildExited), "a dead child ends the wait");
        assert!(signal("deadbeefdeadbeef", Signal::Failed));
        assert!(wait_child(&child, Duration::from_millis(10)));
        assert!(wait_pid_exit(child.id(), Duration::from_millis(500)));
    }
}
