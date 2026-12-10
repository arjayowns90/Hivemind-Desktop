// Release builds are GUI-only (no console window).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// Lightweight kernel CREATE_NO_WINDOW relay (`hivemind-desktop.exe --exec-hidden <exe> [args...]`
/// and `--exec-hidden-cmd <cmd.exe> <raw_args>`).
/// Node's `windowsHide: true` uses SW_HIDE, which still lets console CLIs like `agy.exe`,
/// `powershell.exe`, `taskkill.exe`, and `cmd.exe` flash a brief ConsoleWindowClass on Windows 10
/// when launched from a GUI-subsystem parent. Spawning via Win32 `CREATE_NO_WINDOW` (0x0800_0000)
/// prevents Windows from creating a console window at all.
fn maybe_exec_hidden() -> Option<i32> {
    let mut args = std::env::args_os();
    let _self = args.next()?;
    let mode = args.next()?.to_str()?.to_string();
    if mode != "--exec-hidden" && mode != "--exec-hidden-cmd" {
        return None;
    }
    let target = args.next()?;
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
