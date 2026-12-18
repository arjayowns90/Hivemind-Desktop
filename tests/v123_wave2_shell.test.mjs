// v1.2.3 Wave 2 - Tauri desktop shell: tray, close-to-tray, Start with Windows, window state, backdrop, notifications.
// Static checks only (the Rust side is verified by `cargo check`).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");

const lib = read("src-tauri", "src", "lib.rs");
const cargo = read("src-tauri", "Cargo.toml");
const build = read("src-tauri", "build.rs");
const caps = JSON.parse(read("src-tauri", "capabilities", "default.json"));
const nsi = read("src-tauri", "nsis", "installer.nsi");

const NEW_COMMANDS = [
  "win_quit",
  "win_set_close_to_tray",
  "win_set_start_with_windows",
  "win_get_start_with_windows",
  "win_set_window_effect",
  "win_notify",
];
const ALL_COMMANDS = ["splash_status", "win_minimize", "win_toggle_maximize", "win_close", "win_open_popout", "app_quit", ...NEW_COMMANDS];

describe("v1.2.3 wave 2: Cargo features (no new crates, version unchanged)", () => {
  test("tauri tray-icon feature + windows feature flags", () => {
    assert.match(cargo, /^tauri = \{ version = "2", features = \["tray-icon", "unstable"\] \}/m);
    assert.match(cargo, /^version = "\d+\.\d+\.\d+"$/m);
    for (const f of ["Win32_System_Registry", "Win32_Graphics_Dwm", "UI_Notifications", "Data_Xml_Dom", "Win32_System_Threading"]) {
      assert.ok(cargo.includes(`"${f}"`), f);
    }
    const deps = /\[dependencies\]([\s\S]*?)\[profile/.exec(cargo)[1].split(/\r?\n/).filter((l) => /^[a-z0-9_-]+\s*=/i.test(l)).map((l) => l.split("=")[0].trim());
    // later releases added exactly two reviewed crates: sha2 (v1.3.30 installer re-verify) and windows-core (v1.3.19 COM)
    assert.deepEqual(deps.sort(), ["getrandom", "serde", "serde_json", "sha2", "tauri", "webview2-com", "windows", "windows-core"].sort(), "no unreviewed crates");
    assert.match(read("src-tauri", "Cargo.lock"), /name = "tauri"\r?\nversion = "2\.13\./);
  });
});

describe("v1.2.3 wave 2: system tray + close to tray", () => {
  test("TrayIconBuilder with the app icon, tooltip, Show / Hide + Exit menu, HIVEMIND_NO_TRAY opt-out", () => {
    assert.match(lib, /TrayIconBuilder::with_id\(/);
    assert.match(lib, /\.tooltip\("Hivemind Desktop"\)/);
    assert.match(lib, /\.show_menu_on_left_click\(false\)/);
    assert.match(lib, /app\.default_window_icon\(\)/);
    assert.match(lib, /"Show \/ Hide Hivemind Desktop"/);
    assert.match(lib, /"Exit Hivemind Desktop"/);
    assert.match(lib, /PredefinedMenuItem::separator/);
    assert.match(lib, /"HIVEMIND_NO_TRAY"/);
    assert.match(lib, /MouseButton::Left, button_state: MouseButtonState::Up/);
    assert.match(lib, /"tray-exit" => \{[\s\S]*?kill_backend\(app\);\s*app\.exit\(0\);/);
  });

  test("close_to_tray: AtomicBool, read from state.json settings.closeToTray, false without tray", () => {
    assert.match(lib, /close_to_tray: AtomicBool/);
    assert.match(lib, /"HIVEMIND_DESKTOP_DATA_DIR"/);
    assert.match(lib, /join\("HivemindDesktop"\)/);
    assert.match(lib, /join\("state\.json"\)/);
    assert.match(lib, /get\("settings"\)\?\.get\("closeToTray"\)\?\.as_bool\(\)/);
    assert.match(lib, /trim_start_matches\('\\u\{feff\}'\)/, "UTF-8 BOM tolerated");
    assert.match(lib, /close_to_tray\.store\(tray_ok && initial_close_to_tray\(\)/);
    assert.match(lib, /fn win_set_close_to_tray\(app: AppHandle, enabled: bool\) -> bool/);
  });

  test("win_close hides main when close-to-tray is active; clean exit path unchanged", () => {
    const fn = /fn win_close\(app: AppHandle, window: tauri::Window\)[\s\S]*?\n\}/.exec(lib)?.[0];
    assert.ok(fn);
    assert.match(fn, /if window\.label\(\) == "main" && close_to_tray_active\(&app\) \{[\s\S]*?window\.hide\(\)/);
    assert.match(fn, /if window\.label\(\) == "main" \{\s*kill_backend\(&app\);\s*let _ = window\.close\(\);\s*app\.exit\(0\);/);
    assert.ok(fn.indexOf("close_to_tray_active") < fn.indexOf("kill_backend"), "tray check comes first");
  });

  test("OS close (Alt+F4 / taskbar) of main: prevent_close + hide when close-to-tray is active", () => {
    assert.match(lib, /WindowEvent::CloseRequested \{ api, \.\. \} = event \{[\s\S]*?if close_to_tray_active\(window\.app_handle\(\)\) \{\s*api\.prevent_close\(\);\s*let _ = window\.hide\(\);/);
    assert.match(lib, /on_window_event\([\s\S]*window\.label\(\) == "main"[\s\S]*WindowEvent::Destroyed[\s\S]*kill_backend\(app\);\s*app\.exit\(0\);/);
  });

  test("win_quit: true exit from any window", () => {
    assert.match(lib, /fn win_quit\(app: AppHandle\) \{[\s\S]*?kill_backend\(&app\);\s*app\.exit\(0\);/);
  });
});

describe("v1.2.3 wave 2: Start with Windows", () => {
  test("HKCU Run value HivemindDesktop = quoted exe path; delete tolerates a missing value; non-Windows stubs", () => {
    assert.match(lib, /r"Software\\Microsoft\\Windows\\CurrentVersion\\Run"/);
    assert.match(lib, /VALUE_NAME: &str = "HivemindDesktop"/);
    assert.match(lib, /HKEY_CURRENT_USER/);
    assert.match(lib, /RegSetValueExW\(key, PCWSTR\(value_name\.as_ptr\(\)\), None, REG_SZ/);
    assert.match(lib, /format!\("\\"\{\}\\"", exe\.display\(\)\)/);
    assert.match(lib, /RegDeleteValueW/); assert.match(lib, /ERROR_FILE_NOT_FOUND/);
    assert.match(lib, /fn win_set_start_with_windows\(enabled: bool\) -> Result<bool, String>/);
    assert.match(lib, /fn win_get_start_with_windows\(\) -> bool/);
    assert.match(lib, /#\[cfg\(not\(windows\)\)\]\s*mod autostart/);
  });

  test("uninstaller removes only the HivemindDesktop Run value (inside Section Uninstall)", () => {
    const uninst = /Section Uninstall\r?\n([\s\S]*?)\r?\nSectionEnd/.exec(nsi)[1];
    assert.match(uninst, /^\s*DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "HivemindDesktop"\s*$/m);
    const code = nsi.split(/\r?\n/).map((l) => l.replace(/^\s*;.*$/, "")).join("\n");
    assert.doesNotMatch(code, /\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i, "still zero RMDir /r");
    for (const line of code.split("\n").filter((l) => /HivemindDesktop/i.test(l))) assert.doesNotMatch(line, /\b(RMDir|Delete|DeleteRegKey)\b/i, line);
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(nsi), "ASCII only");
  });
});

describe("v1.2.3 wave 2: window state save / restore", () => {
  test("window_state.json in the data dir, atomic write, saved on close / destroy / exit", () => {
    assert.match(lib, /WINDOW_STATE_FILE: &str = "window_state\.json"/);
    assert.match(lib, /struct WinState \{\s*x: i32,\s*y: i32,\s*width: u32,\s*height: u32,[\s\S]*?maximized: bool,/);
    assert.match(lib, /\.tmp"\)\);[\s\S]*?std::fs::rename\(&tmp/);
    assert.match(lib, /WindowEvent::Moved\(_\) \| tauri::WindowEvent::Resized\(_\) => record_window_state\(window\)/);
    assert.match(lib, /WindowEvent::Destroyed => save_window_states/);
    assert.match(lib, /RunEvent::Exit = event \{\s*(?:handle\.state::<Shell>\(\)\.exiting\.store\(true, Ordering::SeqCst\);\s*)?save_window_states\(handle\);\s*kill_backend\(handle\);/);
    assert.match(lib, /label == "main" \|\| label\.starts_with\("popout-"\)/);
  });

  test("restore validates against available_monitors (overlap + min size + monitor size) before show", () => {
    assert.match(lib, /available_monitors\(\)/);
    assert.match(lib, /MIN_VISIBLE_W: i64 = 120/); assert.match(lib, /MIN_VISIBLE_H: i64 = 80/);
    // v1.2.26 R4: pure rect_fits(MonitorRect)
    assert.match(lib, /st\.width <= (?:ms|m)\.width/); assert.match(lib, /min_w \* scale/);
    const boot = /fn boot\(app: AppHandle\)[\s\S]*?\n\}/.exec(lib)[0];
    assert.ok(boot.indexOf("restore_window_state(&app, &main") > 0 && boot.indexOf("restore_window_state(&app, &main") < boot.indexOf("main.show()"));
    const pop = /async fn win_open_popout[\s\S]*?\n\}/.exec(lib)[0];
    assert.ok(pop.indexOf(".visible(false)") > 0 && pop.indexOf("restore_window_state(&app, &win") < pop.indexOf("win.show()"));
  });
});

describe("v1.2.3 wave 2: backdrop + notifications", () => {
  test("win_set_window_effect: none / mica / acrylic via DWMWA_SYSTEMBACKDROP_TYPE, never crashes", () => {
    assert.match(lib, /fn win_set_window_effect\(webview: tauri::Webview, effect: String\) -> Result<bool, String>/);
    assert.match(lib, /DwmSetWindowAttribute\(hwnd, DWMWA_SYSTEMBACKDROP_TYPE/);
    assert.match(lib, /"none" => 1,/); assert.match(lib, /"mica" => 2,/); assert.match(lib, /"acrylic" => 3,/);
    assert.match(lib, /_ => return Err\(/);
  });

  test("win_notify: sanitized WinRT toast with the app id, attention fallback; WebView2 notifications for local origins", () => {
    assert.match(lib, /fn win_notify\(app: AppHandle, title: String, body: String\) -> Result<bool, String>/);
    assert.match(lib, /clean_text\(&title, 64\)/); assert.match(lib, /clean_text\(&body, 240\)/);
    assert.match(lib, /'&' => out\.push_str\("&amp;"\)/); assert.match(lib, /'<' => out\.push_str\("&lt;"\)/);
    assert.match(lib, /template=\\"ToastGeneric\\"/);
    assert.match(lib, /ToastNotificationManager::CreateToastNotifierWithId/);
    assert.match(lib, /app\.config\(\)\.identifier/);
    assert.match(lib, /request_user_attention\(Some\(tauri::UserAttentionType::Informational\)\)/);
    assert.match(lib, /COREWEBVIEW2_PERMISSION_KIND_MICROPHONE(?: && | \|\| kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS;\s*if wanted && )is_local_origin/);
    assert.match(lib, /COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS(?: && |;\s*if wanted && )is_local_origin/);
  });
});

describe("v1.2.3 wave 2: every command registered, built and permitted", () => {
  test("generate_handler!, build.rs AppManifest and capabilities/default.json", () => {
    const handler = /generate_handler!\[([^\]]*)\]/.exec(lib)[1];
    const kebab = (c) => `allow-${c.replace(/_/g, "-")}`;
    for (const c of ALL_COMMANDS) {
      assert.match(handler, new RegExp(`\\b${c}\\b`), `generate_handler: ${c}`);
      assert.ok(build.includes(`"${c}"`), `build.rs: ${c}`);
      assert.ok(caps.permissions.includes(kebab(c)), `capability: ${kebab(c)}`);
      assert.match(lib, new RegExp(`fn ${c}\\(`), `fn ${c}`);
    }
  });

  test("no personal paths in the shell sources", () => {
    for (const t of [lib, cargo, build, JSON.stringify(caps)]) {
      assert.doesNotMatch(t, /(?<![A-Za-z])[A-Za-z]:\\(?:Users|home)\\/i);
      assert.doesNotMatch(t, /\/Users\/|\/home\//);
    }
  });
});
