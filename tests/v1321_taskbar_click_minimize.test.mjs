// v1.3.21 taskbar click minimize / restore guard:
//   node --test tests/v1321_taskbar_click_minimize.test.mjs
// Pure static checks on files. Fully offline: no app, no browser, no window is ever launched.
//
// Root cause: the process never set an explicit AppUserModelID. Shortcuts (Start menu / desktop / pinned) carry the
// bundle identifier, so a launch that does not go through a shortcut (autostart Run key, installer "Run" after an
// update) put the running window on its own taskbar button. Clicking the pinned icon then started a second process
// that only ever restores + focuses the first one, so a taskbar click could never minimize the window.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const LIB = read("src-tauri", "src", "lib.rs");
const CONF = JSON.parse(read("src-tauri", "tauri.conf.json"));
const MAIN = CONF.app.windows.find((w) => w.label === "main");

function fnBody(name) {
  const start = LIB.indexOf(`fn ${name}(`);
  assert.ok(start >= 0, `fn ${name} exists`);
  const end = LIB.indexOf("\n}\n", start);
  assert.ok(end > start, `fn ${name} has a body`);
  return LIB.slice(start, end + 2);
}

describe("taskbar click minimize / restore", () => {
  test("APP_USER_MODEL_ID equals the bundle identifier stamped on the shortcuts", () => {
    const m = LIB.match(/^const APP_USER_MODEL_ID: &str = "([^"]+)";$/m);
    assert.ok(m, "APP_USER_MODEL_ID const exists");
    assert.equal(m[1], CONF.identifier);
  });

  test("set_app_user_model_id calls SetCurrentProcessExplicitAppUserModelID with APP_USER_MODEL_ID", () => {
    const body = LIB.slice(LIB.indexOf("#[cfg(windows)]\nfn set_app_user_model_id()"));
    assert.ok(body.length > 0, "windows set_app_user_model_id exists");
    const fn = body.slice(0, body.indexOf("\n}\n"));
    assert.match(fn, /SetCurrentProcessExplicitAppUserModelID\(&HSTRING::from\(APP_USER_MODEL_ID\)\)/);
  });

  test("run() sets the AUMID as its very first step, before any instance check or window", () => {
    const run = fnBody("run");
    const firstStmt = run.slice(run.indexOf("{") + 1).trim().split("\n")[0].trim();
    assert.equal(firstStmt, "set_app_user_model_id();");
    assert.ok(run.indexOf("set_app_user_model_id()") < run.indexOf("tauri::Builder::default()"));
  });

  test("main window keeps the native minimize / maximize styles and its taskbar button", () => {
    assert.equal(MAIN.decorations, false, "main stays frameless (no native titlebar)");
    assert.notEqual(MAIN.minimizable, false, "WS_MINIMIZEBOX is required for a taskbar click to minimize");
    assert.notEqual(MAIN.maximizable, false, "WS_MAXIMIZEBOX keeps Aero Snap / maximize");
    assert.notEqual(MAIN.resizable, false, "WS_THICKFRAME keeps resize + snap");
    assert.notEqual(MAIN.skipTaskbar, true, "main must own a taskbar button");
    assert.doesNotMatch(LIB, /&\s*!\s*\(?\s*WS_MINIMIZEBOX|&\s*!\s*\(?\s*WS_SYSMENU|&\s*!\s*\(?\s*WS_CAPTION/, "no code strips the minimize / system menu / caption styles");
  });
});
