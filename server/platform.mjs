import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function getPlatformInfo({ platform = process.platform } = {}) {
  const isWindows = platform === "win32";
  const isMac = platform === "darwin";
  const isLinux = platform === "linux";
  if (!isWindows && !isMac && !isLinux) throw new Error("Unsupported platform");
  const id = isWindows ? "windows" : isMac ? "macos" : "linux";
  const label = isWindows ? "Windows" : isMac ? "macOS" : "Linux";
  return { id, isWindows, isMac, isLinux, label, preview: id !== "windows" };
}

const { id: name, isWindows, isMac, isLinux } = getPlatformInfo();
export const PLATFORM = Object.freeze({ isWindows, isMac, isLinux, name });

// Always use the requested OS's separators, even when running on a different host.
function locations({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const info = getPlatformInfo({ platform });
  const { join } = info.isWindows ? path.win32 : path.posix;
  const config = info.isWindows ? env.APPDATA || join(home, "AppData", "Roaming")
    : info.isMac ? join(home, "Library", "Application Support")
    : env.XDG_CONFIG_HOME || join(home, ".config");
  return { ...info, join, home, env, config };
}

export function defaultAppDataDir(options) {
  const { join, config, isLinux } = locations(options);
  return join(config, "HivemindDesktop");
}

const vendorBins = {
  claude: ".claude/local", codex: ".codex/bin", agy: ".antigravity/bin",
  opencode: ".opencode/bin", cursor: ".cursor/bin", grok: ".grok/bin",
};

export function cliSearchHints(cliName, options) {
  if (!Object.hasOwn(vendorBins, cliName)) return [];
  const { join, home, env, config, isWindows, isMac } = locations(options);
  const dirs = [join(home, ".local", "bin"), join(home, vendorBins[cliName])];
  if (isWindows) {
    const local = env.LOCALAPPDATA || join(home, "AppData", "Local");
    if (cliName === "cursor" || cliName === "agy") {
      dirs.push(join(local, "Programs", cliName === "cursor" ? "cursor" : "Antigravity", "resources", "app", "bin"));
    }
    dirs.push(join(config, "npm"), join(home, "scoop", "shims"), join(local, "Microsoft", "WinGet", "Links"));
  } else {
    if (isMac) {
      if (cliName === "cursor" || cliName === "agy") {
        dirs.push(join("/Applications", cliName === "cursor" ? "Cursor.app" : "Antigravity.app", "Contents/Resources/app/bin"));
      }
      dirs.push("/opt/homebrew/bin");
    }
    dirs.push(join(home, ".npm-global/bin"), join(home, ".nvm/versions/node/*/bin"), "/usr/local/bin", "/usr/bin");
  }
  if (env.NPM_CONFIG_PREFIX) dirs.push(join(env.NPM_CONFIG_PREFIX, isWindows ? "." : "bin"));
  const names = cliName === "cursor" ? ["cursor-agent", "agent", "cursor"] : [cliName];
  const files = isWindows ? names.flatMap(n => [n + ".exe", n + ".cmd"]) : names;
  return [...new Set(dirs.flatMap(dir => files.map(file => join(dir, file))))];
}

// Columns are Windows (local unless roaming), macOS and Linux.
const browserDirs = {
  chrome: ["Google/Chrome/User Data", "Google/Chrome", "google-chrome"],
  edge: ["Microsoft/Edge/User Data", "Microsoft Edge", "microsoft-edge"],
  brave: ["BraveSoftware/Brave-Browser/User Data", "BraveSoftware/Brave-Browser", "BraveSoftware/Brave-Browser"],
  opera: ["Opera Software/Opera Stable", "com.operasoftware.Opera", "opera"],
  vivaldi: ["Vivaldi/User Data", "Vivaldi", "vivaldi"],
  firefox: ["Mozilla/Firefox/Profiles", "Firefox/Profiles", ".mozilla/firefox"],
};

export function browserDataHints(browserId, options) {
  if (!Object.hasOwn(browserDirs, browserId)) return [];
  const { join, home, env, config, isWindows, isMac } = locations(options);
  const [win, mac, linux] = browserDirs[browserId];
  if (isWindows) {
    const roaming = browserId === "firefox" || browserId === "opera";
    const root = roaming ? config : env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [join(root, win)];
  }
  if (isMac) return [join(config, mac)];
  return [join(browserId === "firefox" ? home : config, linux)];
}

export function vaultBackendInfo(options) {
  const { isWindows, isMac } = getPlatformInfo(options);
  const [id, label] = isWindows ? ["dpapi", "Windows DPAPI"]
    : isMac ? ["keychain", "macOS Keychain"] : ["secret-service", "Linux Secret Service"];
  return { id, label, portable: false, requiresRewrapOnBackup: true };
}

export function isRemoteOrNetworkPath(p, { platform = process.platform } = {}) {
  const value = String(p ?? "").trim();
  if (/^(?:[\\/]{2}|(?:smb|file):\/\/)/i.test(value)) return true;
  return platform !== "win32" && /^\/(?:net|Volumes)(?:\/|$)/i.test(path.posix.normalize(value));
}

// Check existing paths only. Never fall back to lexical containment after a failed lookup.
export function isPathContained(rootDir, targetPath, { realpathSync = fs.realpathSync, platform } = {}) {
  let resolvedRoot = null;
  let resolvedTarget = null;
  try {
    resolvedRoot = realpathSync(rootDir);
    resolvedTarget = realpathSync(targetPath);
    const windows = platform ? platform === "win32" : path.win32.isAbsolute(resolvedRoot) && !resolvedRoot.startsWith("/");
    const paths = windows ? path.win32 : path.posix;
    if (!paths.isAbsolute(resolvedRoot) || !paths.isAbsolute(resolvedTarget)) {
      return { ok: false, resolvedRoot, resolvedTarget, reason: "Expected absolute paths" };
    }
    const relative = paths.relative(resolvedRoot, resolvedTarget);
    if (relative === ".." || relative.startsWith(".." + paths.sep) || paths.isAbsolute(relative)) {
      return { ok: false, resolvedRoot, resolvedTarget, reason: "Outside root" };
    }
    return { ok: true, resolvedRoot, resolvedTarget };
  } catch {
    return { ok: false, resolvedRoot, resolvedTarget, reason: "Path resolution failed" };
  }
}

export function spawnOptionsForPlatform(base = {}, options) {
  const result = { ...base };
  if (result.shell) throw new Error("shell execution is forbidden");
  if (getPlatformInfo(options).isWindows) result.windowsHide = true;
  return result;
}

// Callers validate the target before launching. Each argument is passed without shell quoting.
export function fileOpenCommand(targetPath, { reveal = false, platform = process.platform } = {}) {
  const { isWindows, isMac } = getPlatformInfo({ platform });
  if (isWindows) return { cmd: "explorer.exe", args: reveal ? ["/select,", targetPath] : [targetPath] };
  if (isMac) return { cmd: "open", args: reveal ? ["-R", targetPath] : [targetPath] };
  return { cmd: "xdg-open", args: [reveal ? path.posix.dirname(targetPath) : targetPath] };
}

export function platformCapabilities(options) {
  const { isWindows, isMac } = getPlatformInfo(options);
  return {
    nativeFilePicker: true,
    volumeMixerBranding: isWindows,
    centeredResizeSubclass: isWindows,
    globalHotkeys: isWindows,
    seamlessSplashHandoff: isWindows,
    webviewEngine: isWindows ? "webview2" : isMac ? "wkwebview" : "webkitgtk",
  };
}
