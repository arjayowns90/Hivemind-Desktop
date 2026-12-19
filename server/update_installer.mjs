// v1.2.34 one-click update (Windows): the user clicks "Update to vX.Y.Z" -> the release's setup .exe streams into %TEMP%
// with live progress -> it is verified -> a hidden helper waits for this app to exit, runs the installer silently (/S),
// starts the app again and cleans up. Nothing here ever runs without that click.
//
// The helper must outlive the app. Exiting Hivemind kills its whole Node process tree (taskkill /T) and Node's own
// children die with it, so the first helper process only starts a second one and ends: that second one has no living
// parent and is never part of the killed tree. The app is asked to quit only after the second one reported "ready".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnHidden, psHiddenArgs } from "./subprocess.mjs";
import { safeAssetUrl, safeCompanionAssetUrl } from "./updater.mjs";
import { RELEASE_PUBLIC_KEY_PEM, verifyReleaseSignature, hashFileSha256Sync } from "./update_signing.mjs";

export const MIN_INSTALLER_BYTES = 100 * 1024;
export const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;
export const MAX_SIG_BYTES = 16 * 1024;
export const DOWNLOAD_STALL_MS = 30_000;
export const HANDOFF_WAIT_MS = 20_000;
export const HANDOFF_POLL_MS = 200;
export const HANDOFF_READY_MS = 15_000;
const PROGRESS_EVERY_MS = 120;
const MAX_REDIRECTS = 5;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
/** Hosts GitHub redirects release downloads to (their paths are opaque ids, so only the host can be checked). */
const ASSET_HOSTS = new Set(["objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
/** v1.3.30: "staged" = verified installer handed to the desktop shell (seamless single-splash handoff); not cancellable. */
const ACTIVE = new Set(["downloading", "verifying", "installing", "staged"]);

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** One redirect hop of the download: still the repository's own release path or GitHub's asset storage, else null. */
export function safeRedirectUrl(raw, base, repo, { extRe = /\.exe$/i } = {}) {
  try {
    const u = new URL(String(raw || ""), base);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    return ASSET_HOSTS.has(u.hostname) ? u.toString() : safeCompanionAssetUrl(u.toString(), repo, extRe);
  } catch { return null; }
}

/** Is this really a complete, authentic Windows installer? Fails closed on missing checksum or invalid signature. */
export function verifyInstaller({
  head, size, contentLength = null, assetSize = 0, sha256 = null, expectedSha256 = null,
  signature = null, version = null, publicKey = RELEASE_PUBLIC_KEY_PEM, requireSignature = true,
}) {
  if (!(size > MIN_INSTALLER_BYTES)) throw new Error("the downloaded file is too small to be the installer");
  if (contentLength != null && size !== contentLength) throw new Error(`the download is incomplete (${size} of ${contentLength} bytes)`);
  if (assetSize > 0 && size !== assetSize) throw new Error(`the download does not match the release size (${size} of ${assetSize} bytes)`);
  if (!head || head[0] !== 0x4d || head[1] !== 0x5a) throw new Error("the downloaded file is not a Windows program");
  if (!expectedSha256 || !SHA256_HEX_RE.test(String(expectedSha256).trim())) {
    throw new Error("the release is missing a valid SHA-256 checksum");
  }
  if (!sha256 || String(sha256).trim().toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
    throw new Error("the download does not match the release checksum");
  }
  if (requireSignature || signature != null) {
    verifyReleaseSignature(signature, {
      expectedVersion: version,
      expectedSha256: sha256,
      publicKey,
    });
  }
}

/** A PowerShell single-quoted literal (PowerShell also treats typographic single quotes as quotes). */
export const psQuote = (s) => `'${String(s).replace(/['‘’‚‛]/g, "$&$&")}'`;

/** The helper script: wait for `pids` to exit, verify pinned SHA-256, install silently, relaunch, clean up. */
export function buildHandoffScript({ installer, sha256 = "", apps = [], pids = [], self, ready, stageDir = null, waitMs = HANDOFF_WAIT_MS, pollMs = HANDOFF_POLL_MS }) {
  const hash = String(sha256 || "").trim();
  if (!hash) throw new Error("handoff script requires a SHA-256 checksum");
  const ids = pids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const cleanup = stageDir
    ? `Remove-Item -LiteralPath $installer, $ready, $self -Force; Remove-Item -LiteralPath ${psQuote(stageDir)} -Recurse -Force`
    : "Remove-Item -LiteralPath $installer, $ready, $self -Force";
  return [
    "param([switch]$Relay)",
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$self = ${psQuote(self)}`,
    "if ($Relay) {",
    "  $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "  $psi.FileName = Join-Path $PSHOME 'powershell.exe'",
    "  $psi.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"' + $self + '\"'",
    "  $psi.UseShellExecute = $false",
    "  $psi.CreateNoWindow = $true",
    "  [void][System.Diagnostics.Process]::Start($psi)",
    "  exit 0",
    "}",
    `$installer = ${psQuote(installer)}`,
    `$sha256 = ${psQuote(hash)}`,
    `$ready = ${psQuote(ready)}`,
    `$apps = @(${apps.filter(Boolean).map(psQuote).join(", ")})`,
    "'PORT','HIVEMIND_PARENT_PID','HIVEMIND_EXEC_HELPER','HIVEMIND_APP_EXE' | ForEach-Object { Remove-Item -LiteralPath \"Env:$_\" }",
    "Set-Content -LiteralPath $ready -Value 'ready'",
    `$deadline = (Get-Date).AddMilliseconds(${Math.round(waitMs)})`,
    `foreach ($id in @(${ids.join(", ")})) {`,
    `  while ((Get-Process -Id $id) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds ${Math.round(pollMs)} }`,
    "}",
    "if ($sha256 -and ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ieq $sha256)) {",
    "  $psi = New-Object System.Diagnostics.ProcessStartInfo",
    "  $psi.FileName = $installer",
    "  $psi.Arguments = '/S'",
    "  $psi.UseShellExecute = $false",
    "  $psi.CreateNoWindow = $true",
    "  $p = [System.Diagnostics.Process]::Start($psi)",
    "  if ($p) { [void]$p.WaitForExit(180000) }",
    "}",
    "foreach ($app in $apps) {",
    "  if (Test-Path -LiteralPath $app -PathType Leaf) { Start-Process -FilePath $app -WorkingDirectory (Split-Path -LiteralPath $app); break }",
    "}",
    cleanup,
    "",
  ].join("\r\n");
}

/** Where the app is started again: the running app's own exe first, then the default per-user install folder. */
export function relaunchCandidates(env = process.env) {
  const out = [];
  if (env.HIVEMIND_APP_EXE && /\.exe$/i.test(env.HIVEMIND_APP_EXE)) out.push(env.HIVEMIND_APP_EXE);
  if (env.LOCALAPPDATA) out.push(path.win32.join(env.LOCALAPPDATA, "Hivemind Desktop", "hivemind-desktop.exe"));
  return [...new Set(out)];
}

/**
 * createUpdateInstaller({ getStatus, emit, requestExit, ... }) -> { install(), cancel(), progress(), done() }
 *   getStatus(): the update checker's status ({ repo, updateAvailable, latest, assetUrl, assetName, assetSize, assetSha256 })
 *   emit(progress): { stage, pct, downloadedBytes, totalBytes, version, error, restart } on every change
 *   requestExit(): end this server by itself, in case no window quits the app after "installing" + restart: true
 * Network, process start, folders and clocks are injectable; under `node --test` nothing real is ever fetched or started.
 */
export function createUpdateInstaller({
  getStatus, emit = () => {}, requestExit = null, env = process.env, platform = process.platform, fetchImpl = null, spawnImpl = null,
  dataDir = null, tmpDir = null, publicKey = RELEASE_PUBLIC_KEY_PEM, requireSignature = true,
  pids = [Number(env.HIVEMIND_PARENT_PID), process.pid], stallMs = DOWNLOAD_STALL_MS,
  readyTimeoutMs = HANDOFF_READY_MS, readyPollMs = 100, exitFallbackMs = 6000, now = Date.now,
} = {}) {
  const underTest = Boolean(env.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT);
  const updatesBase = dataDir ? path.join(dataDir, "updates") : (tmpDir || path.join(os.tmpdir(), "hivemind-updates"));
  let state = { stage: "idle", pct: 0, downloadedBytes: 0, totalBytes: 0, version: null, error: null, restart: false };
  let ac = null; let job = null; let lastEmit = 0; let late = null; let cancelled = false;
  /** v1.3.30 seamless mode: { installer, sha256, version, stageDir } of the verified installer the shell will run. */
  let staged = null;
  const set = (patch, { throttle = false } = {}) => {
    state = { ...state, ...patch };
    const wait = throttle ? PROGRESS_EVERY_MS - (now() - lastEmit) : 0;
    if (wait > 0) { late ??= setTimeout(send, wait); return; } // the newest numbers always follow, even when the download pauses
    send();
  };
  const send = () => { clearTimeout(late); late = null; lastEmit = now(); emit({ ...state }); };
  const rmTree = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ } };

  async function openAsset(url, repo, signal, { extRe = /\.exe$/i } = {}) {
    const doFetch = fetchImpl || (underTest ? null : globalThis.fetch);
    if (typeof doFetch !== "function") throw new Error("downloads are off under tests");
    let cur = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await doFetch(cur, { signal, redirect: "manual", headers: { accept: "application/octet-stream", "user-agent": "HivemindDesktop-update" } });
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel?.(); } catch { /* nothing to read */ }
        cur = safeRedirectUrl(res.headers?.get?.("location"), cur, repo, { extRe });
        if (!cur) throw new Error("GitHub sent the download to an address that is not allowed");
        continue;
      }
      if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
      return res;
    }
    throw new Error("too many redirects");
  }

  async function download({ url, repo, file, assetSize }) {
    let stall = null;
    const poke = () => { clearTimeout(stall); stall = setTimeout(() => ac?.abort(new Error("the download stalled")), stallMs); };
    let out = null;
    try {
      poke();
      const res = await openAsset(url, repo, ac.signal, { extRe: /\.exe$/i });
      const cl = res.headers?.get?.("content-length");
      const contentLength = cl != null && /^\d+$/.test(String(cl).trim()) ? Number(cl) : null;
      const total = contentLength || assetSize || 0;
      if (total > MAX_INSTALLER_BYTES) throw new Error("the download is larger than expected");
      set({ totalBytes: total });
      out = await fs.promises.open(file, "wx", 0o600);
      const hash = createHash("sha256"); let head = Buffer.alloc(0); let size = 0;
      const reader = res.body.getReader();
      // a body that ignores the abort signal must not keep a cancelled download alive
      const aborted = new Promise((_, reject) => { const no = () => reject(ac.signal.reason || new Error("aborted")); if (ac.signal.aborted) no(); else ac.signal.addEventListener("abort", no, { once: true }); });
      aborted.catch(() => {});
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        poke();
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        if (head.length < 2) head = Buffer.concat([head, buf.subarray(0, 2)]).subarray(0, 2);
        size += buf.length;
        if (size > MAX_INSTALLER_BYTES) throw new Error("the download is larger than expected");
        hash.update(buf); await out.writeFile(buf);
        set({ downloadedBytes: size, pct: total ? Math.min(100, Math.floor((size / total) * 100)) : 0 }, { throttle: true });
      }
      return { size, head, contentLength, sha256: hash.digest("hex") };
    } finally { clearTimeout(stall); await out?.close(); }
  }

  async function downloadSignature({ sigUrl, repo, sigFile }) {
    if (!sigUrl) return null;
    if (!safeCompanionAssetUrl(sigUrl, repo, /\.sig$/i)) throw new Error("the release signature URL is not allowed");
    const res = await openAsset(sigUrl, repo, ac.signal, { extRe: /\.sig$/i });
    const raw = await res.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_SIG_BYTES) throw new Error("the release signature file is too large");
    fs.writeFileSync(sigFile, raw, { encoding: "utf8", flag: "wx", mode: 0o600 });
    try { return JSON.parse(raw); } catch { throw new Error("the release signature file is not valid JSON"); }
  }

  /** Start the helper; resolves once it is up and waiting for us to exit. */
  async function handoff({ installer, sha256, version, stageDir }) {
    const self = path.join(stageDir, `hivemind-update-${version}.ps1`);
    const ready = path.join(stageDir, `hivemind-update-${version}.ready`);
    // BOM: Windows PowerShell 5.1 reads a script without one as ANSI and would garble non-ASCII folder names
    fs.writeFileSync(self, `\uFEFF${buildHandoffScript({ installer, sha256, apps: relaunchCandidates(env), pids, self, ready, stageDir })}`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    try {
      if (!spawnImpl && underTest) throw new Error("the update helper is off under tests");
      const child = spawnHidden("powershell.exe", [...psHiddenArgs(["-ExecutionPolicy", "Bypass", "-File", self]), "-Relay"], { stdio: "ignore", cwd: stageDir, env, noHelper: true, ...(spawnImpl ? { spawnImpl } : {}) });
      let failed = null; child?.on?.("error", (e) => { failed = e; }); child?.unref?.();
      const until = now() + readyTimeoutMs;
      while (!fs.existsSync(ready)) {
        if (failed) throw failed;
        if (now() > until) throw new Error("the update helper did not start");
        await new Promise((r) => setTimeout(r, readyPollMs));
      }
    } catch (e) { rmTree(self); throw e; }
  }

  async function run(st, { seamless = false } = {}) {
    const version = st.latest;
    fs.mkdirSync(updatesBase, { recursive: true, mode: 0o700 });
    const stageDir = fs.mkdtempSync(path.join(updatesBase, `upd-${version}-`));
    const file = path.join(stageDir, `hivemind-update-${version}.exe`);
    const sigFile = path.join(stageDir, `hivemind-update-${version}.exe.sig`);
    try {
      const got = await download({ url: st.assetUrl, repo: st.repo, file, assetSize: st.assetSize || 0 });
      set({ stage: "verifying", pct: 100, downloadedBytes: got.size, totalBytes: got.size });
      let signature = null;
      if (st.assetSigUrl) signature = await downloadSignature({ sigUrl: st.assetSigUrl, repo: st.repo, sigFile });
      const expectedSha256 = st.assetSha256 || (typeof signature?.sha256 === "string" ? signature.sha256 : null);
      if (st.assetSha256 && signature?.sha256 && String(st.assetSha256).toLowerCase() !== String(signature.sha256).toLowerCase()) {
        throw new Error("the release checksum does not match the signed checksum");
      }
      verifyInstaller({ ...got, assetSize: st.assetSize || 0, expectedSha256, signature, version, publicKey, requireSignature });
      if (cancelled) throw new Error("cancelled");
      // Re-verify SHA-256 on disk right before launching the handoff helper
      if (hashFileSha256Sync(file) !== got.sha256) throw new Error("the staged installer changed before launch");
      if (seamless) {
        // v1.3.30 seamless single-splash handoff: the desktop shell (still showing the splash) stops this server,
        // re-verifies the SHA-256, renames its running exe aside, runs the installer silently and hands off to the new
        // version. No helper script, no requestExit: the shell owns the rest of the update.
        staged = { installer: file, sha256: got.sha256, version, stageDir };
        set({ stage: "staged" });
        return;
      }
      set({ stage: "installing" }); // from here on the update can no longer be cancelled
      await handoff({ installer: file, sha256: got.sha256, version, stageDir });
      set({ restart: true });
      if (requestExit) { const t = setTimeout(requestExit, exitFallbackMs); t.unref?.(); }
    } catch (e) {
      rmTree(stageDir);
      if (cancelled) set({ stage: "cancelled", pct: 0, error: null });
      else set({ stage: "error", error: String(e?.message || e).slice(0, 200), restart: false });
    } finally { ac = null; }
  }

  /** Throws (409) when there is nothing safe to install; else the update checker's status. Starts nothing. */
  function preflight() {
    if (platform !== "win32") throw httpError(409, "one-click updates are for the Windows app - use the release page instead");
    const st = getStatus() || {};
    if (!st.updateAvailable || !st.latest) throw httpError(409, "no newer version is known yet - check for updates first");
    if (!/^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]{1,40})?$/.test(st.latest)) throw httpError(409, "the release has an unexpected version number");
    if (!st.assetUrl || !safeAssetUrl(st.assetUrl, st.repo)) throw httpError(409, "this release has no Windows installer");
    return st;
  }

  return {
    progress: () => ({ ...state }),
    /** v2.1.4 pause-for-update: the same checks as install(), without starting anything (the gate asks before pausing). */
    preflight,
    /** Is a download / install running right now (a second click must not start another one)? */
    busy: () => ACTIVE.has(state.stage) && state.stage !== "staged",
    /** v1.3.30: the verified installer waiting for the shell (seamless mode only), else null. */
    staged: () => (staged ? { ...staged } : null),
    /** Resolves when the running job (if any) has settled. */
    done: () => job || Promise.resolve(),
    /** The user clicked Update. Throws (409) when there is nothing safe to install.
     *  seamless (v1.3.30, splash boot gate only): stop at "staged" and let the desktop shell install + hand off. */
    install({ seamless = false } = {}) {
      // A staged installer the shell did not take (it opened this version instead): a normal click starts over with the
      // helper path, so the in-app Update button can never get stuck on "staged".
      const restage = state.stage === "staged" && !seamless;
      if (ACTIVE.has(state.stage) && !restage) return { ...state };
      const st = preflight();
      ac = new AbortController(); cancelled = false; lastEmit = 0;
      set({ stage: "downloading", pct: 0, downloadedBytes: 0, totalBytes: st.assetSize || 0, version: st.latest, error: null, restart: false });
      if (staged?.stageDir) rmTree(staged.stageDir);
      staged = null;
      job = run(st, { seamless: Boolean(seamless) });
      return { ...state };
    },
    cancel() {
      if (!["downloading", "verifying"].includes(state.stage)) throw httpError(409, "there is no download to cancel");
      cancelled = true; ac?.abort(new Error("cancelled"));
      return { ...state };
    },
  };
}
