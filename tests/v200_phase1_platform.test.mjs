import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  PLATFORM, getPlatformInfo, defaultAppDataDir, cliSearchHints, browserDataHints,
  vaultBackendInfo, isRemoteOrNetworkPath, isPathContained, spawnOptionsForPlatform,
  fileOpenCommand, platformCapabilities,
} from "../server/platform.mjs";

test("PLATFORM matches the current runtime", () => {
  const { id, isWindows, isMac, isLinux } = getPlatformInfo();
  assert.deepEqual(PLATFORM, { name: id, isWindows, isMac, isLinux });
});

const systems = [
  ["win32", "windows", "Windows", "dpapi", "webview2", "explorer.exe"],
  ["darwin", "macos", "macOS", "keychain", "wkwebview", "open"],
  ["linux", "linux", "Linux", "secret-service", "webkitgtk", "xdg-open"],
];

for (const [platform, id, label, backend, engine, cmd] of systems) {
  const win = platform === "win32";
  const mac = platform === "darwin";
  const paths = win ? path.win32 : path.posix;
  const home = paths.join(paths.sep, "home");
  const env = { APPDATA: "roaming", LOCALAPPDATA: "local", XDG_CONFIG_HOME: "config" };
  const options = { platform, home, env };
  const support = paths.join(home, "Library", "Application Support");

  test(id + " identity, capabilities and vault policy", () => {
    assert.deepEqual(getPlatformInfo(options), {
      id, label, isWindows: win, isMac: mac, isLinux: !win && !mac, preview: !win,
    });
    assert.deepEqual(platformCapabilities(options), {
      nativeFilePicker: true, volumeMixerBranding: win, centeredResizeSubclass: win,
      globalHotkeys: win, seamlessSplashHandoff: win, webviewEngine: engine,
    });
    const vault = vaultBackendInfo(options);
    assert.equal(vault.id, backend);
    assert.ok(vault.label);
    assert.equal(vault.portable, false);
    assert.equal(vault.requiresRewrapOnBackup, true);
  });

  test(id + " configuration overrides and defaults", () => {
    const app = "HivemindDesktop";
    const fallback = win ? paths.join(home, "AppData", "Roaming") : mac ? support : paths.join(home, ".config");
    assert.equal(defaultAppDataDir(options), paths.join(win ? "roaming" : mac ? support : "config", app));
    assert.equal(defaultAppDataDir({ platform, home, env: {} }), paths.join(fallback, app));
  });

  test(id + " CLI search order and package locations", () => {
    for (const cli of ["claude", "codex", "agy", "opencode", "cursor", "grok"]) {
      const hints = cliSearchHints(cli, options);
      assert.ok(hints[0].startsWith(paths.join(home, ".local", "bin") + paths.sep));
      assert.ok(hints.includes(win ? paths.join("roaming", "npm", cli + ".cmd")
        : paths.join(mac ? "/opt/homebrew/bin" : "/usr/bin", cli)));
    }
    assert.deepEqual(cliSearchHints("../unknown", options), []);
  });

  test(id + " browser profile roots", () => {
    for (const [browser, windows, macos, linux] of [
      ["chrome", "local/Google/Chrome/User Data", "Google/Chrome", "config/google-chrome"],
      ["edge", "local/Microsoft/Edge/User Data", "Microsoft Edge", "config/microsoft-edge"],
      ["brave", "local/BraveSoftware/Brave-Browser/User Data", "BraveSoftware/Brave-Browser", "config/BraveSoftware/Brave-Browser"],
      ["opera", "roaming/Opera Software/Opera Stable", "com.operasoftware.Opera", "config/opera"],
      ["vivaldi", "local/Vivaldi/User Data", "Vivaldi", "config/vivaldi"],
      ["firefox", "roaming/Mozilla/Firefox/Profiles", "Firefox/Profiles", paths.join(home, ".mozilla/firefox")],
    ]) {
      const expected = win ? paths.normalize(windows) : mac ? paths.join(support, macos) : linux;
      assert.ok(browserDataHints(browser, options).includes(expected), browser);
    }
    assert.deepEqual(browserDataHints("unknown", options), []);
  });

  test(id + " network paths and local lookalikes", () => {
    for (const value of ["\\\\a\\b", "//a/b", "\\\\?\\UNC\\a\\b", "smb://a/b", "FILE://a/b"]) {
      assert.equal(isRemoteOrNetworkPath(value, options), true);
    }
    if (!win) {
      assert.equal(isRemoteOrNetworkPath("/net/share", options), true);
      assert.equal(isRemoteOrNetworkPath("/Volumes/share", options), true);
    }
    assert.equal(isRemoteOrNetworkPath("/network/file", options), false);
  });

  test(id + " containment checks canonical paths and directory boundaries", () => {
    const root = paths.join(home, "root") + paths.sep;
    const outside = paths.join(home, "root-other", "file");
    const link = paths.join(root, "link");
    const realpathSync = p => p === link ? outside : paths.normalize(p);
    const check = target => isPathContained(root, target, { platform, realpathSync });
    assert.equal(check(root).ok, true);
    assert.equal(check(paths.join(root, "nested", "file")).ok, true);
    assert.equal(check(root + ".." + paths.sep + "escape").ok, false);
    assert.equal(check(root.toUpperCase() + "file").ok, win);
    const escaped = check(link);
    assert.equal(escaped.ok, false);
    assert.equal(escaped.resolvedRoot, root);
    assert.equal(escaped.resolvedTarget, outside);
    assert.ok(escaped.reason);
    assert.equal(isPathContained(root, link, { platform, realpathSync() { throw new Error(); } }).ok, false);
  });

  test(id + " shell-free spawning and file commands", () => {
    const base = Object.freeze({ shell: false, windowsHide: false });
    assert.deepEqual(spawnOptionsForPlatform(base, options), { shell: false, windowsHide: win });
    assert.deepEqual(spawnOptionsForPlatform({}, options), win ? { windowsHide: true } : {});
    assert.throws(() => spawnOptionsForPlatform({ shell: true }, options), /shell/);
    assert.throws(() => spawnOptionsForPlatform({ shell: "sh" }, options), /shell/);
    const target = paths.join(home, "sample file");
    assert.deepEqual(fileOpenCommand(target, options), { cmd, args: [target] });
    assert.deepEqual(fileOpenCommand(target, { platform, reveal: true }), {
      cmd, args: win ? ["/select,", target] : mac ? ["-R", target] : [home],
    });
  });
}

test("CI covers all three systems with Node 24 and Rust", () => {
  const ci = fs.readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  for (const runner of ["windows-latest", "macos-latest", "ubuntu-latest"]) {
    assert.equal(ci.split(runner).length - 1, 2);
  }
  assert.match(ci, /node-version:\s*["']?24\b/);
  for (const step of ["node scripts/check.mjs", "node scripts/tdz_audit.mjs",
    "tests/v200_phase1_platform.test.mjs", "cargo test", "cargo check"]) {
    assert.ok(ci.includes(step), step);
  }
});
