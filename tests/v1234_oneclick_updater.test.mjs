// v1.2.34 one-click update: official asset resolution, streaming download + cancel, installer checks, the hidden
// install + relaunch helper script, the HTTP routes and the in-app progress card. Nothing real is downloaded or started.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { safeAssetUrl, pickSetupAsset, createUpdateChecker } from "../server/updater.mjs";
import { createUpdateInstaller, buildHandoffScript, verifyInstaller, safeRedirectUrl, relaunchCandidates, psQuote, MIN_INSTALLER_BYTES } from "../server/update_installer.mjs";
import { signReleasePayload } from "../server/update_signing.mjs";
import { updateCardView, updateButtonText, updateStatusLine } from "../web/update_ui.js";
import { aboutHtml } from "../web/settings_modal.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const BROWSER = findBrowser();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPO = "your-org/hmd";
const GH = ["https://github", "com"].join(".");
const DL = `${GH}/${REPO}/releases/download/v9.9.9`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-upd-"));
after(() => rmDirRetry(tmp));
let dirN = 0;
const freshDir = () => { const d = path.join(tmp, `d${++dirN}`); fs.mkdirSync(d); return d; };

/** A fake setup program: MZ + filler (never a runnable file). */
const exe = (size = 300_000) => { const b = Buffer.alloc(size, 7); b[0] = 0x4d; b[1] = 0x5a; return b; };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const TEST_KP = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const DEFAULT_EXE = exe();
const DEFAULT_SHA = sha(DEFAULT_EXE);
const DEFAULT_SIG = signReleasePayload({ version: "9.9.9", sha256: DEFAULT_SHA }, TEST_KP.privateKey);
const chunks = (buf, n = 6) => Array.from({ length: n }, (_, i) => buf.subarray(Math.floor((i * buf.length) / n), Math.floor(((i + 1) * buf.length) / n)));
const response = (buf, { headers = { "content-length": String(buf.length) }, gapMs = 0, hang = false } = {}) => new Response(new ReadableStream({
  async start(c) {
    try { for (const x of chunks(buf)) { c.enqueue(new Uint8Array(x)); if (gapMs) await sleep(gapMs); } if (!hang) c.close(); } catch { /* cancelled */ }
  },
}), { status: 200, headers });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to } });
const asset = (name, over = {}) => ({ name, size: 300_000, state: "uploaded", browser_download_url: `${DL}/${name}`, ...over });
const STATUS = { repo: REPO, updateAvailable: true, latest: "9.9.9", assetUrl: `${DL}/Hivemind-Desktop-Setup.exe`, assetSigUrl: `${DL}/Hivemind-Desktop-Setup.exe.sig`, assetSize: 0, assetSha256: DEFAULT_SHA };

/** Installer with a fake helper process: the spawn is recorded and the "ready" file appears like the real one's. */
function rig({ status = {}, fetchImpl, ready = true, sigObj = DEFAULT_SIG, ...over } = {}) {
  const dir = freshDir();
  const events = [];
  const spawned = [];
  const exits = [];
  const wrappedFetch = fetchImpl ? async (u, o) => {
    if (String(u).endsWith(".sig")) return new Response(JSON.stringify(sigObj), { status: 200 });
    return fetchImpl(u, o);
  } : null;
  const inst = createUpdateInstaller({
    getStatus: () => ({ ...STATUS, ...status }), emit: (p) => events.push(p), fetchImpl: wrappedFetch, tmpDir: dir, platform: "win32", pids: [111, 222],
    publicKey: TEST_KP.publicKey,
    env: { HIVEMIND_APP_EXE: "C:\\Apps\\Hivemind Desktop\\hivemind-desktop.exe", LOCALAPPDATA: "C:\\Local" },
    readyPollMs: 5, readyTimeoutMs: 400, exitFallbackMs: 20, requestExit: () => exits.push(1),
    spawnImpl: (file, args, opts) => {
      const ps1 = args[args.indexOf("-File") + 1];
      spawned.push({ file, args, opts, ps1, script: fs.readFileSync(ps1, "utf8") });
      if (ready) fs.writeFileSync(ps1.replace(/\.ps1$/, ".ready"), "ready");
      return { on() {}, unref() {} };
    },
    ...over,
  });
  return { inst, events, spawned, exits, dir, stages: () => events.map((e) => e.stage).filter((s, i, a) => s !== a[i - 1]), files: () => fs.readdirSync(dir).sort() };
}

describe("official release asset", () => {
  test("safeAssetUrl: only this repository's release downloads or GitHub's asset host, https, no credentials / port, .exe", () => {
    const ok = `${DL}/Hivemind-Desktop-Setup.exe`;
    assert.equal(safeAssetUrl(ok, REPO), ok);
    const upper = ok.replace("your-org/hmd", "Your-Org/HMD");
    assert.equal(safeAssetUrl(upper, REPO), upper, "GitHub slugs ignore case");
    const obj = "https://objects.githubusercontent.com/x/1/setup.exe?sig=1";
    assert.equal(safeAssetUrl(obj, REPO), obj);
    for (const bad of [
      ok.replace("https:", "http:"), `https://${"github"}.com.evil.example/${REPO}/releases/download/v9/a-setup.exe`, ok.replace("github.com", "evil.example"), ok.replace("://", "://me:pw@"), ok.replace(".com/", ".com:8443/"),
      ok.replace(".exe", ".msi"), `${DL}/x.zip?f=.exe`, `${DL}/x.zip#.exe`, `${GH}/someone/else/releases/download/v1/a-setup.exe`, `${GH}/${REPO}/archive/a-setup.exe`,
      `${DL}/../../../../../someone/else/releases/download/v1/a-setup.exe`, "https://raw.githubusercontent.com/a/b/setup.exe", "https://objects.githubusercontent.com/x/setup.zip", "file:///C:/a-setup.exe", "", null,
    ]) assert.equal(safeAssetUrl(bad, REPO), null, String(bad));
    assert.equal(safeAssetUrl(ok, ""), null, "no repository, no download");
  });

  test("pickSetupAsset: the named setup file wins, *-setup.exe works, everything else is ignored", () => {
    const named = asset("Hivemind-Desktop-Setup.exe", { digest: `sha256:${"AB".repeat(32)}` });
    const tauri = asset("Hivemind.Desktop_9.9.9_x64-setup.exe");
    assert.deepEqual(pickSetupAsset([tauri, named], REPO, { arch: "x64" }), { url: named.browser_download_url, name: named.name, size: 300_000, sha256: "ab".repeat(32) });
    assert.equal(pickSetupAsset([asset("notes.txt"), asset("hivemind-desktop.exe"), tauri], REPO, { arch: "x64" }).name, tauri.name);
    assert.equal(pickSetupAsset([asset("Hivemind.Desktop_9.9.9_arm64-setup.exe"), tauri], REPO, { arch: "x64" }).name, tauri.name, "never another CPU's installer");
    assert.equal(pickSetupAsset([asset("a-setup.exe", { browser_download_url: "https://evil.example/a-setup.exe" })], REPO), null);
    assert.equal(pickSetupAsset([asset("a-setup.exe", { state: "starter" })], REPO), null, "still uploading");
    assert.equal(pickSetupAsset(null, REPO), null);
  });

  test("the checker exposes asset + notes; a manual check works with the automatic one off, and nothing else does", async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return { ok: true, status: 200, json: async () => ({ tag_name: "v9.9.9", html_url: `${GH}/${REPO}/releases/tag/v9.9.9`, body: "Notes", assets: [asset("Hivemind-Desktop-Setup.exe")] }) }; };
    const u = createUpdateChecker({ currentVersion: "1.3.0", getSettings: () => ({ check: false, repo: REPO }), fetchImpl, env: {} });
    assert.equal((await u.check({ force: true })).enabled, false);
    assert.equal(calls, 0, "off = no request");
    const s = await u.check({ force: true, manual: true });
    assert.deepEqual([s.updateAvailable, s.assetName, s.assetSize, s.assetUrl, s.releaseNotes], [true, "Hivemind-Desktop-Setup.exe", 300_000, `${DL}/Hivemind-Desktop-Setup.exe`, "Notes"]);
    assert.equal(calls, 1);
  });

  test("stable users are never offered a pre-release: only /releases/latest is asked, and prerelease/draft answers never count", async () => {
    const urls = [];
    let rel = {};
    const fetchImpl = async (u) => { urls.push(String(u)); return { ok: true, status: 200, json: async () => ({ html_url: `${GH}/${REPO}/releases/tag/v2.0.0-beta.1`, assets: [asset("Hivemind-Desktop-Setup.exe")], ...rel }) }; };
    const u = createUpdateChecker({ currentVersion: "1.3.36", getSettings: () => ({ check: true, repo: REPO }), fetchImpl, env: {} });
    rel = { tag_name: "v2.0.0-beta.1", prerelease: true, draft: false };
    assert.equal((await u.check({ force: true })).updateAvailable, false, "a prerelease is never an update for a stable build");
    rel = { tag_name: "v2.0.0", prerelease: false, draft: true };
    assert.equal((await u.check({ force: true })).updateAvailable, false, "a draft is never an update");
    rel = { tag_name: "v2.0.0", prerelease: false, draft: false };
    assert.equal((await u.check({ force: true })).updateAvailable, true, "the stable release still is");
    assert.ok(urls.every((x) => x.endsWith(`/repos/${REPO}/releases/latest`)), "never lists /releases (which includes prereleases)");
  });

  test("redirect hops: GitHub's asset storage or the same repository only", () => {
    assert.ok(safeRedirectUrl("https://release-assets.githubusercontent.com/x/1?sig=2", DL, REPO));
    assert.ok(safeRedirectUrl(`/${REPO}/releases/download/v9/a-setup.exe`, DL, REPO));
    for (const bad of [
      "https://evil.example/a.exe", "http://objects.githubusercontent.com/a", "https://release-assets.githubusercontent.com.evil.example/a",
      "https://u:p@objects.githubusercontent.com/a", "https://objects.githubusercontent.com:444/a", null,
    ]) assert.equal(safeRedirectUrl(bad, DL, REPO), null, String(bad));
  });
});

describe("download, checks and cancel", () => {
  test("verifyInstaller: size, completeness, MZ header, mandatory checksum and Ed25519 signature", () => {
    const good = { head: Buffer.from("MZ"), size: 300_000, sha256: DEFAULT_SHA, expectedSha256: DEFAULT_SHA, signature: DEFAULT_SIG, version: "9.9.9", publicKey: TEST_KP.publicKey };
    verifyInstaller(good);
    verifyInstaller({ ...good, contentLength: 300_000, assetSize: 300_000 });
    assert.throws(() => verifyInstaller({ ...good, size: 0 }), /too small/);
    assert.throws(() => verifyInstaller({ ...good, size: MIN_INSTALLER_BYTES }), /too small/);
    assert.throws(() => verifyInstaller({ ...good, contentLength: 300_001 }), /incomplete/);
    assert.throws(() => verifyInstaller({ ...good, assetSize: 5 }), /release size/);
    assert.throws(() => verifyInstaller({ ...good, head: Buffer.from("PK") }), /not a Windows program/);
    assert.throws(() => verifyInstaller({ ...good, expectedSha256: null }), /checksum/);
    assert.throws(() => verifyInstaller({ ...good, sha256: "a".repeat(64), expectedSha256: "b".repeat(64) }), /checksum/);
    assert.throws(() => verifyInstaller({ ...good, signature: null }), /signature/);
  });

  test("nothing happens before the click; then redirect -> progress -> verify -> helper -> restart", async () => {
    const body = exe();
    const urls = [];
    const r = rig({
      status: { assetSize: body.length, assetSha256: sha(body) },
      fetchImpl: async (u, o) => {
        urls.push(u);
        assert.equal(o.redirect, "manual");
        assert.ok(o.signal);
        return urls.length === 1 ? redirect("https://release-assets.githubusercontent.com/x/1?sig=2") : response(body, { gapMs: 60 });
      },
    });
    await sleep(30);
    assert.equal(urls.length, 0);
    assert.equal(r.inst.progress().stage, "idle");
    assert.equal(r.inst.install().stage, "downloading");
    assert.equal(r.inst.install().stage, "downloading", "a second click joins the running update");
    await r.inst.done();
    assert.deepEqual(urls, [STATUS.assetUrl, "https://release-assets.githubusercontent.com/x/1?sig=2"]);
    assert.deepEqual(r.stages(), ["downloading", "verifying", "installing"]);
    const down = r.events.filter((e) => e.stage === "downloading");
    assert.ok(down.some((e) => e.pct > 0 && e.pct < 100), "live percentages");
    assert.ok(down.every((e, i) => !i || e.pct >= down[i - 1].pct));
    assert.ok(r.events.every((e) => e.version === "9.9.9" && ["stage", "pct", "downloadedBytes", "totalBytes", "version", "error"].every((k) => k in e)));
    assert.equal(r.events.filter((e) => e.restart).length, 1, "the app is told to quit once, only after the helper is up");
    assert.equal(r.events.at(-1).restart, true);
    const stagedExe = path.join(path.dirname(r.spawned[0].ps1), "hivemind-update-9.9.9.exe");
    assert.deepEqual(fs.readFileSync(stagedExe), body);
    await sleep(60);
    assert.equal(r.exits.length, 1, "the server ends itself when no window does");
  });

  test("a paused download still reports its newest percentage", async () => {
    const body = exe();
    const r = rig({ fetchImpl: async () => response(body, { hang: true, headers: { "content-length": String(body.length * 2) } }) });
    r.inst.install();
    await sleep(400);
    assert.equal(r.events.at(-1).pct, 50);
    r.inst.cancel();
    await r.inst.done();
  });

  test("cancel: stops at once, removes the partial file, starts nothing, and can be retried", async () => {
    const body = exe();
    let hang = true;
    const r = rig({ fetchImpl: async () => response(body, hang ? { hang, headers: { "content-length": "9999999" } } : {}) });
    assert.throws(() => r.inst.cancel(), (e) => e.status === 409);
    r.inst.install();
    await sleep(80);
    r.inst.cancel();
    await r.inst.done();
    assert.equal(r.inst.progress().stage, "cancelled");
    assert.deepEqual(r.files(), []);
    assert.equal(r.spawned.length, 0);
    hang = false;
    r.inst.install();
    await r.inst.done();
    assert.equal(r.inst.progress().stage, "installing");
    assert.throws(() => r.inst.cancel(), (e) => e.status === 409);
  });

  test("bad downloads never reach the helper and leave nothing behind", async () => {
    const body = exe();
    const zip = exe();
    zip[0] = 0x50;
    for (const [why, fetchImpl, status, re] of [
      ["not a program", async () => response(zip), {}, /not a Windows program/],
      ["tiny", async () => response(exe(5000)), {}, /too small/],
      ["cut off", async () => response(body, { headers: { "content-length": "300001" } }), {}, /incomplete/],
      ["wrong checksum", async () => response(body), { assetSha256: "0".repeat(64) }, /checksum/],
      ["HTTP error", async () => new Response("no", { status: 404 }), {}, /HTTP 404/],
      ["redirect elsewhere", async () => redirect("https://evil.example/a.exe"), {}, /not allowed/],
      ["redirect loop", async () => redirect(STATUS.assetUrl), {}, /too many redirects/],
      ["offline", async () => { throw new Error("offline"); }, {}, /offline/],
    ]) {
      const r = rig({ fetchImpl, status });
      r.inst.install();
      await r.inst.done();
      assert.equal(r.inst.progress().stage, "error", why);
      assert.match(r.inst.progress().error, re);
      assert.equal(r.spawned.length, 0, why);
      assert.deepEqual(r.files(), [], why);
      assert.equal(r.exits.length, 0);
    }
  });

  test("a stalled download gives up", async () => {
    const r = rig({ stallMs: 60, fetchImpl: async () => response(exe(), { hang: true, headers: {} }) });
    r.inst.install();
    await r.inst.done();
    assert.match(r.inst.progress().error, /stalled/);
  });

  test("refused up front: no update, no installer asset, foreign URL, odd version, not Windows", () => {
    const no = (over, why) => assert.throws(() => rig(over).inst.install(), (e) => e.status === 409 && e.message.length > 10, why);
    no({ status: { updateAvailable: false } }, "no update");
    no({ status: { assetUrl: null } }, "no asset");
    no({ status: { assetUrl: "https://evil.example/a-setup.exe" } }, "foreign URL");
    no({ status: { latest: "..\\..\\x" } }, "odd version");
    no({ platform: "linux" }, "not Windows");
  });
});

describe("hidden install + relaunch helper", () => {
  const spec = {
    installer: "C:\\T\\hivemind-update-9.9.9.exe", sha256: "ab", apps: ["C:\\Apps\\hivemind-desktop.exe"], pids: [111, 222, NaN, 0, "x"],
    self: "C:\\T\\hivemind-update-9.9.9.ps1", ready: "C:\\T\\hivemind-update-9.9.9.ready",
  };

  test("script: wait for both processes (200 ms, 20 s), /S, relaunch, delete its own files - in that order", () => {
    const s = buildHandoffScript(spec);
    assert.match(s, /111, 222\)/);
    assert.match(s, /20000/);
    assert.match(s, /Start-Sleep -Milliseconds 200/);
    const order = ["Get-Process -Id", "Get-FileHash", "'/S'", "Start-Process -FilePath", "Remove-Item -LiteralPath $installer"].map((x) => s.lastIndexOf(x));
    assert.ok(order.every((x, i) => x > 0 && (!i || x > order[i - 1])), String(order));
    assert.doesNotMatch(s, /\/P\b|RunAs|cmd\.exe/, "no wizard, no elevation, no console");
    assert.ok(s.includes("CreateNoWindow = $true"));
  });

  test("started fully hidden through a short-lived relay, outside the process tree the app kills on exit", async () => {
    const r = rig({ fetchImpl: async () => response(exe()) });
    r.inst.install();
    await r.inst.done();
    assert.equal(r.spawned.length, 1);
    const { file, args, opts, script } = r.spawned[0];
    assert.match(file, /powershell\.exe$/, "never through the app's own exe, which must not be locked");
    assert.equal(opts.windowsHide, true);
    assert.ok(args.includes("Hidden") && args.includes("-NonInteractive") && args.at(-1) === "-Relay");
    assert.ok(script.startsWith("\uFEFF"), "BOM: folder names with accents survive PowerShell 5.1");
    const a = script.indexOf("'C:\\Apps\\Hivemind Desktop\\hivemind-desktop.exe'");
    const b = script.indexOf("'C:\\Local\\Hivemind Desktop\\hivemind-desktop.exe'");
    assert.ok(a > 0 && b > a, "running exe first, then the default folder");
    assert.ok(script.toLowerCase().includes(sha(exe())), "the file is checked again right before it runs");
  });

  test("a helper that cannot start never closes the app", async () => {
    const r = rig({ ready: false, fetchImpl: async () => response(exe()) });
    r.inst.install();
    await r.inst.done();
    assert.equal(r.inst.progress().stage, "error");
    assert.ok(!r.events.some((e) => e.restart));
    await sleep(40);
    assert.equal(r.exits.length, 0);
    assert.deepEqual(r.files(), []);
  });

  test("under the test runner nothing real is fetched or started", async () => {
    const a = rig({ fetchImpl: null });
    a.inst.install();
    await a.inst.done();
    assert.match(a.inst.progress().error, /tests/);
    const b = rig({ fetchImpl: async () => response(exe()), spawnImpl: null });
    b.inst.install();
    await b.inst.done();
    assert.match(b.inst.progress().error, /tests/);
  });

  test("quoting + relaunch targets", () => {
    assert.equal(psQuote("C:\\O'Neil\\a"), "'C:\\O''Neil\\a'");
    assert.deepEqual(relaunchCandidates({ LOCALAPPDATA: "C:\\L" }), ["C:\\L\\Hivemind Desktop\\hivemind-desktop.exe"]);
    assert.deepEqual(relaunchCandidates({ HIVEMIND_APP_EXE: "x.bat" }), []);
    assert.match(read("src-tauri", "src", "lib.rs"), /HIVEMIND_APP_EXE/);
  });

  test("the script parses in Windows PowerShell", { skip: process.platform === "win32" ? false : "Windows only" }, () => {
    const f = path.join(freshDir(), "h.ps1");
    fs.writeFileSync(f, `\uFEFF${buildHandoffScript({ ...spec, apps: ["C:\\Üñ O'Neil\\a.exe"] })}`);
    const cmd = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile(${psQuote(f)}, [ref]$null, [ref]$e); $e.Count`;
    assert.equal(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { windowsHide: true, encoding: "utf8" }).trim(), "0");
  });
});

describe("what the user sees", () => {
  test("card text for every stage", () => {
    const v = (p) => updateCardView({ version: "1.2.35", ...p });
    const d = v({ stage: "downloading", pct: 64, downloadedBytes: 64 * 1048576, totalBytes: 100 * 1048576 });
    assert.equal(d.title, "Downloading v1.2.35 · 64%");
    assert.match(d.detail, /64.* MB of 100.* MB/);
    assert.deepEqual([d.pct, d.indeterminate, d.action], [64, false, "cancel"]);
    assert.equal(v({ stage: "downloading", downloadedBytes: 10 }).indeterminate, true, "unknown size = moving bar, no made-up percentage");
    assert.equal(v({ stage: "installing" }).title, "Installing update — restarting…");
    assert.equal(v({ stage: "installing" }).action, null);
    assert.equal(v({ stage: "error", error: "offline" }).action, "retry");
    assert.equal(v({ stage: "cancelled" }), null);
    assert.equal(updateCardView({ stage: "idle" }), null);
  });

  test("button + About texts", () => {
    assert.equal(updateButtonText({ enabled: true, updateAvailable: true, latest: "1.2.35" }), "Update to v1.2.35");
    assert.equal(updateButtonText({ enabled: true, updateAvailable: false, latest: "1.3.0" }), "");
    assert.equal(updateButtonText(null), "");
    assert.match(updateStatusLine({ repo: REPO, enabled: true, latest: "1.3.0", current: "1.3.0" }), /up to date/i);
    assert.match(aboutHtml({ version: "1.3.0" }), /data-au-check[^>]*>Check for updates<[\s\S]*data-au-go[^>]* hidden/);
  });

  // v2.1.4: replaced the "Update now?" confirm box - with bees working the server pauses new work and the card offers
  // Restart now / Cancel (full behaviour: tests/v214_update_pause_resume.test.mjs)
  test("bees still working: no confirm box; the server pauses and the card offers Restart now / Cancel", () => {
    const ui = read("web", "update_ui.js");
    assert.doesNotMatch(read("web", "app.js"), /confirmStart:[\s\S]{0,200}status === "working"[\s\S]{0,120}confirmBox\(/);
    assert.match(ui, /if \(p\?\.stage === "pending"\) pending\(/);
    assert.match(ui, /data-upd="restart">Restart now<\/button><button type="button" data-upd="cancel">Cancel</);
  });
});

describe("real server + headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let demo;
  let page;
  let gate;
  let spawned = 0;
  const dir = freshDir();
  const body = exe(400_000);
  const call = (p, b) => fetch(demo.url + p, { headers: { "x-hivemind-token": demo.app.accessToken, "content-type": "application/json" }, ...(b ? { method: "POST", body: JSON.stringify(b) } : {}) });
  const halfThenWait = () => new Response(new ReadableStream({
    async start(c) {
      c.enqueue(new Uint8Array(body.subarray(0, 200_000)));
      await new Promise((r) => { gate = r; });
      try { c.enqueue(new Uint8Array(body.subarray(200_000))); c.close(); } catch { /* cancelled */ }
    },
  }), { status: 200, headers: { "content-length": String(body.length) } });

  before(async () => {
    const bodySha = sha(body);
    const bodySig = signReleasePayload({ version: "9.9.9", sha256: bodySha }, TEST_KP.privateKey);
    demo = await startDemo({
      port: 0,
      serverOptions: {
        requireAuth: true,
        allowCustomRepo: true,
        openLocal: async () => ({ ok: true }),
        updateFetch: async () => ({ ok: true, status: 200, json: async () => ({ tag_name: "v9.9.9", html_url: `${GH}/${REPO}/releases/tag/v9.9.9`, body: "Notes", assets: [
          asset("Hivemind-Desktop-Setup.exe", { size: body.length, digest: `sha256:${bodySha}` }),
          asset("Hivemind-Desktop-Setup.exe.sig", { size: 256 }),
        ] }) }),
        updateInstallOptions: {
          tmpDir: dir, dataDir: null, platform: "win32", readyPollMs: 5, requestExit: null, publicKey: TEST_KP.publicKey,
          fetchImpl: async (u) => (String(u).endsWith(".sig") ? new Response(JSON.stringify(bodySig), { status: 200 }) : halfThenWait()),
          spawnImpl: (_f, args) => { spawned++; fs.writeFileSync(args[args.indexOf("-File") + 1].replace(/\.ps1$/, ".ready"), "x"); return { on() {}, unref() {} }; },
        },
      },
    });
    for (const w of demo.app.store.state.workers) if (w.status === "working") w.status = "done";
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
  });
  after(async () => { gate?.(); await page?.close(); await demo?.close(); await rmDirRetry(demo?.dataDir); });

  test("HTTP: token needed, 409 before a check, ON by default, disable stops automatic checks", async () => {
    assert.equal((await fetch(`${demo.url}/api/updates/install`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
    assert.equal((await call("/api/updates/install", {})).status, 409);
    assert.equal((await call("/api/updates/cancel", {})).status, 409);
    assert.equal(demo.app.store.getUpdateSettings().check, true, "automatic updates ON by default");
    demo.app.store.setUpdateSettings({ check: false, repo: REPO });
    assert.equal((await (await call("/api/updates")).json()).enabled, false, "disabled stops automatic check");
  });

  test("Settings › About: clicking About in sidebar reaches it on the FIRST click; 'Check for updates' finds it; same button in About and top bar", async () => {
    await page.evaluate(`document.getElementById("btnSettings").click(); true`);
    await page.waitFor(`!!document.querySelector('[data-sec="appinfo"]')`);
    // Click "About" ONCE in the left sidebar and verify it lands directly in view on click #1
    await page.evaluate(`document.querySelector('[data-sec="appinfo"]').click(); true`);
    await page.waitFor(`!!document.querySelector("[data-au-check]")`);
    await sleep(250);
    const vis = await page.evaluate(`(() => {
      const body = document.querySelector(".set-body");
      const about = document.querySelector('[data-content="appinfo"]');
      const nav = document.querySelector('[data-sec="appinfo"]');
      const br = body.getBoundingClientRect(); const ar = about.getBoundingClientRect();
      return { inView: ar.top >= br.top - 20 && ar.bottom <= br.bottom + 20, navOn: nav.classList.contains("on"), brTop: br.top, brBot: br.bottom, arTop: ar.top, arBot: ar.bottom };
    })()`);
    assert.equal(vis.inView, true, `About must be visible on first click: ${JSON.stringify(vis)}`);
    assert.equal(vis.navOn, true, `About nav button must stay active: ${JSON.stringify(vis)}`);
    assert.equal(await page.evaluate(`document.getElementById("updatePill").hidden`), true);
    await page.evaluate(`document.querySelector("[data-au-check]").click(); true`);
    await page.waitFor(`!document.querySelector("[data-au-go]").hidden`);
    assert.deepEqual(await page.evaluate(`["[data-au-go]", "#updatePill"].map((s) => document.querySelector(s).textContent.trim())`), ["Update to v9.9.9", "Update to v9.9.9"]);
    const j = await (await call("/api/updates")).json();
    assert.deepEqual([j.assetName, j.assetSize, j.releaseNotes, j.install.stage], ["Hivemind-Desktop-Setup.exe", body.length, "Notes", "idle"]);
    await page.evaluate(`document.getElementById("modalBack").hidden = true; document.getElementById("modalBack").innerHTML = ""; true`);
  });

  test("one click: slim card with a live bar and Cancel, fully inside the window; Cancel clears it", async () => {
    await page.evaluate(`window.__open = 0; window.open = () => { window.__open++; }; document.getElementById("updatePill").click(); true`);
    await page.waitFor(`/50%/.test(document.querySelector(".upd-title")?.textContent || "")`);
    await page.waitFor(`(() => { const b = document.querySelector("#updateCard .upd-bar")?.getBoundingClientRect(); const f = document.querySelector("#updateCard .upd-bar i")?.getBoundingClientRect(); return b && f && b.width > 0 && Math.abs(f.width / b.width - 0.5) < 0.03; })()`);
    const g = await page.evaluate(`(() => {
      const c = document.getElementById("updateCard"); const r = c.getBoundingClientRect();
      const b = c.querySelector(".upd-bar").getBoundingClientRect(); const f = c.querySelector(".upd-bar i").getBoundingClientRect();
      return { t: c.querySelector(".upd-title").textContent, l: r.left, top: r.top, right: innerWidth - r.right, bottom: innerHeight - r.bottom, fill: f.width / b.width,
        over: c.scrollWidth - c.clientWidth, btn: c.querySelector('[data-upd="cancel"]').textContent.trim(), hit: c.contains(document.elementFromPoint(r.left + 20, r.top + 20)) };
    })()`);
    assert.equal(g.t, "Downloading v9.9.9 · 50%");
    assert.ok(g.l >= 0 && g.right >= 0 && g.top >= 0 && g.bottom >= 0 && g.over <= 0 && g.hit, JSON.stringify(g));
    assert.ok(Math.abs(g.fill - 0.5) < 0.03, JSON.stringify(g));
    assert.equal(g.btn, "Cancel");
    await page.evaluate(`document.querySelector('[data-upd="cancel"]').click(); true`);
    await page.waitFor(`!document.getElementById("updateCard")`);
    assert.equal(spawned, 0);
  });

  test("a page reload keeps showing a running download; it ends with 'restarting' and no browser tab", async () => {
    await page.evaluate(`document.getElementById("updatePill").click(); true`);
    await page.waitFor(`!!document.getElementById("updateCard")`);
    demo.app.store.setUpdateSettings({ check: true });
    await page.evaluate(`location.reload(); true`);
    await sleep(400);
    await page.waitFor(`!!document.getElementById("updateCard")`, 15000);
    gate();
    await page.waitFor(`/Installing update — restarting/.test(document.querySelector(".upd-title")?.textContent || "")`);
    for (let i = 0; i < 50 && !demo.app.updateInstaller.progress().restart; i++) await sleep(50);
    assert.equal(spawned, 1);
    assert.equal(demo.app.updateInstaller.progress().restart, true);
    assert.equal(await page.evaluate(`window.__open || 0`), 0);
    assert.deepEqual(page.errors, []);
  });
});
