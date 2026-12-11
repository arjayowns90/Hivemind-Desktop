// Release builds are GUI-only (no console window).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Environment every relayed child gets (unless the caller already set it). v1.2.4: Antigravity's `agy.exe` starts a
/// detached `agy.exe --bg-updater`, whose own `agy.exe --version` grandchild is launched WITHOUT CREATE_NO_WINDOW and
/// flashed a black ConsoleWindowClass on Windows 10. `AGY_CLI_DISABLE_AUTO_UPDATE=true` is agy's official switch (verified live: agy only honours the exact value "true", "1" is ignored) that
/// stops the background updater from starting at all (agy still updates itself when the user runs it directly).
const ZERO_FLASH_ENV: &[(&str, &str)] = &[("AGY_CLI_DISABLE_AUTO_UPDATE", "true")];

/// v1.2.4: Win32 Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE that the relay assigns ITSELF to before spawning,
/// so the CLI and every descendant (even a detached `--bg-updater`) are created inside the job with no race window.
/// The relay never closes the handle: the kernel closes it when the relay exits (normally, or killed by the Node
/// server on timeout / Stop), which terminates every process still left in the tree - no orphan can outlive the
/// command, keep its stdout pipe open, or flash a console later.
#[cfg(windows)]
fn enter_kill_on_close_job() -> bool {
    use windows::core::PCWSTR;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;
    // SAFETY: plain Win32 calls on a fresh job handle; `info` is a live, correctly sized stack value for the call.
    unsafe {
        let Ok(job) = CreateJobObjectW(None, PCWSTR::null()) else { return false };
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        let set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set.is_err() {
            return false;
        }
        // Intentionally leaked: the handle must live exactly as long as the relay process.
        AssignProcessToJobObject(job, GetCurrentProcess()).is_ok()
    }
}

/// Lightweight kernel CREATE_NO_WINDOW relay (`hivemind-desktop.exe --exec-hidden [--reap-tree] <exe> [args...]`
/// and `--exec-hidden-cmd [--reap-tree] <cmd.exe> <raw_args>`).
/// Node's `windowsHide: true` uses SW_HIDE, which still lets console CLIs like `agy.exe`,
/// `powershell.exe`, `taskkill.exe`, and `cmd.exe` flash a brief ConsoleWindowClass on Windows 10
/// when launched from a GUI-subsystem parent. Spawning via Win32 `CREATE_NO_WINDOW` (0x0800_0000)
/// prevents Windows from creating a console window at all.
/// v1.2.4 zero-flash for grandchildren too: ZERO_FLASH_ENV (no agy background updater) + (only with `--reap-tree`)
/// a kill-on-close Job Object around the whole process tree (see enter_kill_on_close_job).
fn maybe_exec_hidden() -> Option<i32> {
    let mut args = std::env::args_os();
    let _self = args.next()?;
    let mode = args.next()?.to_str()?.to_string();
    if mode != "--exec-hidden" && mode != "--exec-hidden-cmd" {
        return None;
    }
    // v1.2.4: the kill-on-close Job Object is OPT-IN (`--exec-hidden --reap-tree <exe> ...`) and only used for one-shot
    // probes (`agy usage --json`, `--version`, git, powershell). Interactive terminal sessions and bee runs never pass
    // it, so a browser / editor / dev server the user opens from them (e.g. `codex login`) is never force-killed.
    let mut target = args.next()?;
    let reap_tree = target.to_str() == Some("--reap-tree");
    if reap_tree {
        target = args.next()?;
    }
    #[cfg(windows)]
    if reap_tree {
        let _in_job = enter_kill_on_close_job(); // best effort: an already-restricted parent job may refuse nesting
    }
    #[cfg(not(windows))]
    let _ = reap_tree;
    let mut cmd = std::process::Command::new(&target);
    if mode == "--exec-hidden-cmd" {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let raw = args.next().unwrap_or_default();
            cmd.raw_arg(raw);
        }
        #[cfg(not(windows))]
        {
            cmd.args(args);
        }
    } else {
        cmd.args(args);
    }
    for (k, v) in ZERO_FLASH_ENV {
        if std::env::var_os(k).is_none() {
            cmd.env(k, v);
        }
    }
    cmd.stdin(std::process::Stdio::inherit())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.status() {
        Ok(s) => Some(s.code().unwrap_or(1)),
        Err(_) => Some(127),
    }
}

fn main() {
    if let Some(code) = maybe_exec_hidden() {
        std::process::exit(code);
    }
    hivemind_desktop_lib::run();
}
