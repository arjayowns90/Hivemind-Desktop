// v1.3.30 seamless single-splash update handoff + honest 5-step splash progress bar.
// Covers: the pure bar helpers (no reset on download start, step labels), the server's "staged" seamless mode
// (unit + real HTTP boot-status), and source guards for the Rust handoff protocol and the NSIS /HMDHANDOFF switch.
// The pure Rust helpers (5-step mapping, CLI flag parsing, exe rename / cleanup, named-event ready signal) are unit-tested
// in src-tauri/src/boot_progress.rs + handoff.rs (`cargo test`). Nothing real is downloaded, installed or started here.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { nextShown, stepLabel } from "../web/splash_progress.js";
import { createUpdateInstaller } from "../server/update_installer.mjs";
import { signReleasePayload } from "../server/update_signing.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { startServer } from "../server/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v1330-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const freshDir = () => { const d = path.join(tmp, `d${++n}`); fs.mkdirSync(d); return d; };

const exe = (size = 300_000) => { const b = Buffer.alloc(size, 7); b[0] = 0x4d; b[1] = 0x5a; return b; };
const sha = (b) => createHash("sha256").update(b).digest("hex");
const KP = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const BODY = exe();
const SHA = sha(BODY);
const VERSION = "99.0.0";
const SIG = signReleasePayload({ version: VERSION, sha256: SHA }, KP.privateKey);
const DL = `https://github.com/${DEFAULT_REPO}/releases/download/v${VERSION}`;
const fakeFetch = async (u) => {
  if (String(u).endsWith(".sig")) return new Response(JSON.stringify(SIG), { status: 200 });
  return new Response(BODY, { status: 200, headers: { "content-length": String(BODY.length) } });
};

// ------------------------------------------------------------------------------------------------ honest bar (JS)
describe("v1.3.30 honest splash bar helpers (web/splash_progress.js)", () => {
  test("the bar only moves forward: starting a download never resets it (the old v1.3.15 reset is gone)", () => {
    let shown = 0;
    // shell bands: 1/5 Launch 0-.2, 2/5 Checking .2-.4, 3/5 Downloading .4-.6 (real %), 4/5 Installing .6-.8, 5/5 Opening .8-1
    for (const p of [0.02, 0.1, 0.19, 0.22, 0.4, 0.49, 0.58, 0.59, 0.6, 0.75, 0.8, 0.9, 1]) {
      const next = nextShown(shown, p);
      assert.ok(next >= shown, `never backwards at ${p}`);
      shown = next;
    }
    assert.equal(shown, 1);
    assert.equal(nextShown(0.84, 0.08), 0.84, "a lower value (old-style download restart at 8 %) is ignored");
  });

  test("download sub-progress flows smoothly inside step 3", () => {
    let shown = 0.4; const seen = [];
    for (let pct = 0; pct <= 100; pct += 5) { shown = nextShown(shown, 0.4 + 0.2 * 0.9 * pct / 100); seen.push(shown); }
    assert.ok(seen.every((v, i) => !i || v > seen[i - 1]), "strictly increasing with the real percentage");
    assert.ok(seen.at(-1) < 0.6, "100 % download stays inside step 3 (verifying / installing still to come)");
  });

  test("junk progress keeps the current value; values are clamped", () => {
    for (const junk of [undefined, null, NaN, "abc", Infinity, -Infinity]) assert.equal(nextShown(0.3, junk), 0.3, String(junk));
    assert.equal(nextShown(0.3, 7), 1);
    assert.equal(nextShown(0.3, -1), 0.3);
    assert.equal(nextShown(0, "0.5"), 0.5);
  });

  test("step labels: 'n/5' on the update path, 'n/4' when up to date, empty for junk", () => {
    assert.equal(stepLabel(1, 5), "1/5");
    assert.equal(stepLabel(5, 5), "5/5");
    assert.equal(stepLabel(3, 4), "3/4");
    for (const [a, b] of [[0, 0], [0, 5], [6, 5], [1.5, 5], [undefined, 5], [2, undefined], ["x", 5]]) assert.equal(stepLabel(a, b), "", `${a}/${b}`);
  });

  test("splash.js uses the helpers, shows the step, and no longer resets the bar on 'Downloading update'", () => {
    const js = read("web", "splash.js");
    const html = read("web", "splash.html");
    assert.match(js, /import \{ nextShown, stepLabel \} from "\.\/splash_progress\.js";/);
    assert.match(js, /setStatus\(s\.text, s\.progress, s\.step, s\.steps\)/);
    assert.doesNotMatch(js, /inDownloadPhase/, "v1.3.15 download-phase bar reset removed");
    assert.doesNotMatch(js, /startsWith\("Downloading update"\)/);
    assert.match(html, /<span class="step" id="stepNo">1\/5<\/span>/);
    // GPU rule 9: the counter is static text (no animation / will-change / backdrop-filter layer churn)
    const stepCss = html.match(/\.status \.step \{[^}]*\}/)?.[0] || "";
    assert.ok(stepCss && !/will-change|backdrop-filter|animation|transition/.test(stepCss), stepCss);
  });
});

// ------------------------------------------------------------------------------------------------ server staged mode
describe("v1.3.30 seamless mode stops at a verified 'staged' installer (server)", () => {
  const rig = (over = {}) => {
    const dir = freshDir(); const events = []; const spawned = []; const exits = [];
    const inst = createUpdateInstaller({
      getStatus: () => ({ repo: DEFAULT_REPO, updateAvailable: true, latest: VERSION, assetUrl: `${DL}/Hivemind-Desktop-Setup.exe`, assetSigUrl: `${DL}/Hivemind-Desktop-Setup.exe.sig`, assetSize: 0, assetSha256: SHA }),
      emit: (p) => events.push(p), fetchImpl: fakeFetch, dataDir: dir, platform: "win32", publicKey: KP.publicKey,
      env: {}, exitFallbackMs: 10, readyPollMs: 5, readyTimeoutMs: 100, requestExit: () => exits.push(1),
      spawnImpl: (...a) => { spawned.push(a); return { on() {}, unref() {} }; },
      ...over,
    });
    return { inst, events, spawned, exits, dir };
  };

  test("seamless: download -> verify -> staged; no helper script, no self-exit; staged() exposes path + SHA-256", async () => {
    const r = rig();
    assert.equal(r.inst.staged(), null);
    assert.equal(r.inst.install({ seamless: true }).stage, "downloading");
    await r.inst.done();
    const stages = r.events.map((e) => e.stage).filter((s, i, a) => s !== a[i - 1]);
    assert.deepEqual(stages, ["downloading", "verifying", "staged"]);
    assert.equal(r.spawned.length, 0, "the shell installs; no PowerShell helper is started");
    await new Promise((res) => setTimeout(res, 40));
    assert.equal(r.exits.length, 0, "the server never ends itself in seamless mode (the shell stops it)");
    const s = r.inst.staged();
    assert.equal(s.version, VERSION);
    assert.equal(s.sha256, SHA);
    assert.ok(s.installer.startsWith(path.join(r.dir, "updates")) && s.installer.endsWith(".exe"), s.installer);
    assert.equal(sha(fs.readFileSync(s.installer)), SHA, "the staged file is exactly the verified installer");
    assert.equal(r.inst.install({ seamless: true }).stage, "staged", "a second request joins the staged update (no re-download)");
    assert.throws(() => r.inst.cancel(), /no download to cancel/, "a staged update is no longer cancellable");
    // the shell opened this version instead of installing: a normal in-app click starts over (never stuck on "staged")
    assert.equal(r.inst.install().stage, "downloading");
    assert.equal(fs.existsSync(path.dirname(s.installer)), false, "the untaken stage folder is removed");
    await r.inst.done();
    assert.equal(r.inst.progress().stage, "error", "legacy helper path ran (the fake helper never reports ready)");
    assert.equal(r.inst.staged(), null);
  });

  test("a failed verification never stages anything (error, stage folder removed)", async () => {
    const r = rig({ fetchImpl: async (u) => (String(u).endsWith(".sig") ? new Response(JSON.stringify(SIG)) : new Response(exe(300_001), { status: 200 })) });
    r.inst.install({ seamless: true });
    await r.inst.done();
    assert.equal(r.inst.progress().stage, "error");
    assert.equal(r.inst.staged(), null);
    assert.deepEqual(fs.readdirSync(path.join(r.dir, "updates")), [], "stage folder cleaned up");
  });

  test("legacy (non-seamless) click path is unchanged: helper handoff + restart flag", async () => {
    const r = rig({ readyPollMs: 5, readyTimeoutMs: 400, spawnImpl: (file, args) => { const ps1 = args[args.indexOf("-File") + 1]; fs.writeFileSync(ps1.replace(/\.ps1$/, ".ready"), "ready"); return { on() {}, unref() {} }; } });
    r.inst.install();
    await r.inst.done();
    assert.equal(r.inst.progress().stage, "installing");
    assert.equal(r.inst.progress().restart, true);
    assert.equal(r.inst.staged(), null);
  });

  test("GET /api/updates/boot-status?seamless=1 hands the staged installer to the shell (real HTTP, token auth)", async () => {
    const dir = freshDir();
    const release = { tag_name: `v${VERSION}`, html_url: `https://github.com/${DEFAULT_REPO}/releases/tag/v${VERSION}`, draft: false, prerelease: false, body: "",
      assets: [
        { name: "Hivemind-Desktop-Setup.exe", size: BODY.length, state: "uploaded", digest: `sha256:${SHA}`, browser_download_url: `${DL}/Hivemind-Desktop-Setup.exe` },
        { name: "Hivemind-Desktop-Setup.exe.sig", size: 200, state: "uploaded", browser_download_url: `${DL}/Hivemind-Desktop-Setup.exe.sig` },
      ] };
    const spawned = [];
    const srv = await startServer({
      dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), port: 0, accessToken: "tok1330", requireAuth: true, updatePollMs: 0,
      updateFetch: async () => new Response(JSON.stringify(release), { status: 200, headers: { "content-type": "application/json" } }),
      updateInstallOptions: { allowAutoInstallInTest: true, platform: "win32", fetchImpl: fakeFetch, publicKey: KP.publicKey, spawnImpl: (...a) => { spawned.push(a); return { on() {}, unref() {} }; } },
    });
    const get = async (q = "?seamless=1") => (await fetch(`http://127.0.0.1:${srv.port}/api/updates/boot-status${q}`, { headers: { "x-hivemind-token": "tok1330" } })).json();
    try {
      const first = await get();
      assert.equal(first.state, "updating");
      assert.equal(first.stage, "downloading");
      await srv.updateInstaller.done();
      const staged = await get();
      assert.equal(staged.state, "staged");
      assert.equal(staged.version, VERSION);
      assert.equal(staged.sha256, SHA);
      assert.ok(staged.installer.startsWith(path.join(dir, "updates")), "installer lives in <data dir>/updates (the only folder the shell accepts)");
      assert.equal(sha(fs.readFileSync(staged.installer)), SHA);
      assert.equal(spawned.length, 0, "no helper process in seamless mode");
      const unauth = await fetch(`http://127.0.0.1:${srv.port}/api/updates/boot-status?seamless=1`);
      assert.equal(unauth.status, 401, "the installer path is only ever given to the token holder");
    } finally {
      await srv.close();
    }
  });
});

// ------------------------------------------------------------------------------------------------ Rust + NSIS guards
describe("v1.3.30 handoff protocol guards (lib.rs / handoff.rs / installer.nsi)", () => {
  const lib = read("src-tauri", "src", "lib.rs");
  const hand = read("src-tauri", "src", "handoff.rs");
  const nsi = read("src-tauri", "nsis", "installer.nsi");
  const fnBody = (src, sig) => {
    const i = src.indexOf(sig); assert.ok(i >= 0, sig);
    let depth = 0; let j = src.indexOf("{", i);
    for (let k = j; k < src.length; k++) { if (src[k] === "{") depth++; else if (src[k] === "}" && --depth === 0) return src.slice(i, k + 1); }
    return src.slice(i);
  };

  test("NSIS: /HMDHANDOFF skips Restart Manager's force-kill of the still-open splash; normal installs still close the app", () => {
    const install = /Section Install\n([\s\S]*?)\nSectionEnd/.exec(nsi)[1];
    assert.match(install, /\$\{GetOptions\} \$CMDLINE "\/HMDHANDOFF" \$R9\s*\$\{If\} \$\{Errors\}\s*!insertmacro CheckIfAppIsRunning "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe" "\$\{PRODUCTNAME\}"\s*\$\{EndIf\}/);
    assert.ok(install.indexOf("/HMDHANDOFF") < install.indexOf('File "${MAINBINARYSRCPATH}"'));
    assert.match(hand, /pub const INSTALLER_HANDOFF_SWITCH: &str = "\/HMDHANDOFF";/);
  });

  test("seamless install order: stop server -> re-verify SHA-256 -> rename exe aside -> silent install -> plan", () => {
    const body = fnBody(lib, "fn seamless_install(app: &AppHandle, resp: &BootUpdateResp) -> Gate {");
    const order = ["staged_installer_ok", "kill_backend(app)", "sha256_matches", "rename_aside(&exe, pid)", "run_installer_silently(", "plan_after_install(", "handoff_to_new_version("];
    let last = -1;
    for (const k of order) { const i = body.indexOf(k); assert.ok(i > last, `${k} in order`); last = i; }
    assert.match(body, /handoff::quarantine_partial\(&exe, &aside\)/, "partial replacement is quarantined before restore");
    assert.match(body, /handoff::restore_aside\(&exe, &aside\)/, "aside exe is restored on failed install/handoff");
    assert.match(body, /RestoreAndContinue => \{\s*rollback\([\s\S]*?\);\s*Gate::RestartBackend/, "nothing installed -> our exe is put back and this version boots");
  });

  test("handoff: lock released before the new exe starts; condition-based bounded wait; every outcome ends the splash", () => {
    const body = fnBody(lib, "fn handoff_to_new_version(app: &AppHandle, exe: &Path, tag: &str) -> Gate {");
    assert.ok(body.indexOf("release_single_instance()") < body.indexOf("cmd.spawn()"), "single-instance lock released first");
    assert.match(body, /handoff::HANDOFF_ARGS_ENV, webview_args\(\)/, "the new process learns our exact WebView2 args");
    assert.match(body, /events\.wait\(&child, WAIT_SLICE\)/, "waits on the named events + child handle (no sleep guess)");
    assert.match(body, /HANDOFF_READY_TIMEOUT/, "bounded");
    assert.doesNotMatch(body, /thread::sleep/, "no arbitrary sleeps in the handoff wait");
    for (const o of ["Ready", "Failed", "TimedOut", "ChildExited"]) assert.match(body, new RegExp(`HandoffOutcome::${o}`), o);
    assert.match(body, /allow_foreground\(child\.id\(\)\)/, "the new window may take the focus");
    const inst = fnBody(lib, "fn run_installer_silently(");
    assert.match(inst, /wait_child\(&child, WAIT_SLICE\)/);
    assert.match(inst, /INSTALL_TIMEOUT/);
    assert.doesNotMatch(inst, /thread::sleep/);
  });

  test("child: no second splash, no update gate, ready only after main painted, failure surfaces an error", () => {
    assert.match(lib, /if !test_background_mode\(\) && handoff_args\(\)\.is_none\(\) \{\s*create_splash\(&handle\);/);
    const boot = fnBody(lib, "fn boot(app: AppHandle) {");
    assert.match(boot, /let mut gate_on = !bg_test && handoff\.is_none\(\);/);
    const painted = boot.indexOf("painted_rx.recv_timeout(PAINT_TIMEOUT)");
    const ready = boot.indexOf("handoff::signal(&h.token, handoff::Signal::Ready)", painted);
    assert.ok(painted > 0 && ready > painted, "ready is signalled after the first real paint");
    assert.ok(boot.indexOf("wait_pid_exit(h.old_pid", ready) < boot.indexOf("main.set_focus()"), "focus only after the old splash is gone");
    const fail = fnBody(lib, "fn fail(app: &AppHandle, msg: String) {");
    assert.match(fail, /handoff::Signal::Failed/);
    assert.match(fail, /create_splash\(app\)/, "a failing child shows its own error + Quit, never an invisible process");
  });

  test("run(): handoff args parsed once, leftover *.old exes cleaned on every launch, mutex handle kept for release", () => {
    const run = fnBody(lib, "pub fn run() {");
    assert.match(run, /HANDOFF\.set\(handoff::parse_handoff_args\(&argv\)\)/);
    assert.match(run, /handoff::cleanup_leftovers\(&exe\)/);
    assert.match(lib, /SINGLE_INSTANCE_HANDLE\.store\(handle\.0 as isize, Ordering::SeqCst\)/);
    assert.match(fnBody(lib, "fn release_single_instance() {"), /SINGLE_INSTANCE_HANDLE\.swap\(0, Ordering::SeqCst\)/);
  });

  test("GPU core law: the handoff adds no new window type or surface and keeps one webview_args() everywhere", () => {
    for (const banned of ["WS_POPUP", "CS_DROPSHADOW", "SetWindowRgn", "WM_NCACTIVATE", "transparent(true)"]) assert.ok(!hand.includes(banned), banned);
    const cs = fnBody(lib, "fn create_splash(app: &AppHandle) {");
    assert.match(cs, /additional_browser_args\(webview_args\(\)\)/);
    assert.match(hand, /pub fn webview_args_match/);
  });
});
