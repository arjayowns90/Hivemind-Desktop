// Hivemind Desktop v1.2.2 Wave 1: seamless in-place NSIS upgrades (+ uninstall safety proof), smart clickable chat
// links + safe local open endpoints, the image Side Preview Panel, and context-sensitive right-click menus everywhere.
// Fully offline: every data / project folder is a temp dir and OS launches are recorded by an injected fake launcher.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.mjs";
import { launchDesktop, GUI_LAUNCHERS } from "../server/subprocess.mjs";
import { StateStore } from "../server/state_store.mjs";
import {
  validateWebUrl, resolveLocalPath, openCommand, isBlockedExtension, effectiveExtension, sniffImage, looksBinary,
  BLOCKED_EXTENSIONS, IMAGE_TYPES, PREVIEW_MAX_BYTES, CONTENT_MAX_BYTES,
} from "../server/local_open.mjs";
import { renderInline, classifyLink, extractLinks, looksLikeLinkTarget, baseName } from "../web/render_utils.js";
import { normalizeItems, menuHtml, clampToViewport, SEPARATOR } from "../web/context_menu.js";
import { threadMenu, projectMenu, fileLinkMenu, imageMenu, webLinkMenu, messageMenu, beeMenu, panelMenu, BLOCKED_OPEN_EXTENSIONS, blockedForOpen } from "../web/menu_items.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const BS = String.fromCharCode(92); // backslash (Windows paths are built at runtime: the privacy scan forbids literal drive paths)
const winPath = (drive, ...parts) => [`${drive}:`, ...parts].join(BS);
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v122-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fake-png-body-0123456789")]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake-jpeg")]);

// ============================================================ 1. NSIS
describe("1. NSIS: seamless in-place upgrade + uninstall safety", () => {
  const conf = JSON.parse(read("src-tauri", "tauri.conf.json"));
  const nsi = read("src-tauri", "nsis", "installer.nsi");
  const hooks = read("src-tauri", "nsis", "hooks.nsh");
  const nsisFiles = fs.readdirSync(path.join(ROOT, "src-tauri", "nsis")).filter((f) => /\.(nsi|nsh)$/i.test(f));
  const code = (t) => t.split(/\r?\n/).map((l) => l.replace(/^\s*;.*$/, "")).join("\n"); // drop full-line comments

  test("tauri.conf.json wires the custom template AND keeps the installer hooks (Tauri 2 schema keys)", () => {
    assert.equal(conf.bundle.windows.nsis.template, "./nsis/installer.nsi");
    assert.equal(conf.bundle.windows.nsis.installerHooks, "./nsis/hooks.nsh");
    for (const k of ["template", "installerHooks"]) assert.ok(fs.existsSync(path.join(ROOT, "src-tauri", conf.bundle.windows.nsis[k])), k);
    assert.deepEqual(nsisFiles.sort(), ["hooks.nsh", "installer.nsi"]);
  });

  test("template is Tauri 2.13's own installer.nsi (handlebars intact) and matches the tauri crate in Cargo.lock", () => {
    for (const s of ["Target {{installer_target}}", '!include "{{installer_hooks}}"', "{{#each resources}}", "{{#each resources_dirs}}", '!include "pages\\reinstall.nsh"',
      "Section Install", "Section Uninstall", "!insertmacro NSIS_HOOK_PREFINISHPAGE", "Function .onInit"]) assert.ok(nsi.includes(s), s);
    const lock = read("src-tauri", "Cargo.lock");
    const tauriVer = /name = "tauri"\r?\nversion = "(\d+\.\d+)\./.exec(lock)?.[1];
    assert.equal(tauriVer, "2.13", "re-extract the template when Tauri is upgraded");
    assert.match(nsi, /Tauri 2\.13 CLI/);
  });

  test("existing installs skip the 'Already Installed' page: HmdPageReinstall marks an in-place update + Abort (v1.2.18: any version)", () => {
    const c = code(nsi);
    assert.match(c, /^Page custom HmdPageReinstall PageLeaveReinstall$/m);
    assert.doesNotMatch(c, /^Page custom PageReinstall /m, "Tauri's page is only reached through the wrapper");
    const fn = /Function HmdPageReinstall\n([\s\S]*?)\nFunctionEnd/.exec(c)?.[1];
    assert.ok(fn, "wrapper function");
    // wrapper comes after reinstall.nsh (which defines PageReinstall / FindWixInstall) and before the Page line
    assert.ok(c.indexOf('!include "pages\\reinstall.nsh"') < c.indexOf("Function HmdPageReinstall"));
    assert.ok(c.indexOf("FunctionEnd", c.indexOf("Function HmdPageReinstall")) < c.indexOf("Page custom HmdPageReinstall"));
    // exact decision: no WiX install + an existing NSIS install with a version + we are newer -> mark + Abort (skip page)
    assert.match(fn, /Call FindWixInstall\s+\$\{If\} \$WixSearchResult == ""/);
    assert.match(fn, /ReadRegStr \$ExistingVersion SHCTX "\$\{UNINSTKEY\}" "DisplayVersion"/);
    assert.match(fn, /nsis_tauri_utils::SemverCompare "\$\{VERSION\}" \$ExistingVersion\s+Pop \$VersionCompareResult/);
    assert.match(fn, /StrCpy \$HmdInPlaceUpgrade 1\s+Abort/);
    assert.doesNotMatch(fn, /\$\{If\} \$VersionCompareResult = 1/, "v1.2.18: older, same AND newer versions all skip the page");
    assert.match(fn, /Call PageReinstall\s*$/, "WiX migration (or downgrade with downgrades disabled): Tauri's original page");
    // the skip path never uninstalls anything: no ExecWait / uninstall command in the wrapper
    assert.doesNotMatch(fn, /ExecWait|UninstallString"\s*\n\s*Exec|uninstall\.exe/i);
  });

  test("in-place update closes the running app, overwrites $INSTDIR and rewrites the registry version", () => {
    const install = /Section Install\n([\s\S]*?)\nSectionEnd/.exec(code(nsi))[1];
    const iRun = install.indexOf('!insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"');
    const iFile = install.indexOf('File "${MAINBINARYSRCPATH}"');
    assert.ok(iRun > 0 && iFile > iRun, "running hivemind-desktop.exe is closed before files are overwritten");
    assert.match(install, /SetOutPath \$INSTDIR/);
    assert.match(install, /WriteRegStr SHCTX "\$\{UNINSTKEY\}" "DisplayVersion" "\$\{VERSION\}"/);
  });

  test("the CLI selector page is shown on interactive upgrades too (hooks.nsh, skipped only on /S /P /UPDATE)", () => {
    const create = /Function CliSelectPageCreate([\s\S]*?)FunctionEnd/.exec(hooks)[1];
    assert.doesNotMatch(create, /\$\{If\} \$HmdInPlaceUpgrade = 1\s+Abort/, "interactive upgrades must show the CLI checkbox page");
    assert.match(create, /!ifdef HMD_INPLACE_UPGRADE\s+\$\{If\} \$HmdInPlaceUpgrade = 1[\s\S]*MUI_HEADER_TEXT "Select Installed AI CLIs"/);
    assert.ok(nsi.indexOf("!define HMD_INPLACE_UPGRADE") > 0 && nsi.indexOf("!define HMD_INPLACE_UPGRADE") < nsi.indexOf("!insertmacro NSIS_HOOK_PREFINISHPAGE"));
    assert.ok(nsi.indexOf("Var HmdInPlaceUpgrade") < nsi.indexOf("!insertmacro NSIS_HOOK_PREFINISHPAGE"));
  });

  test("HARD SAFETY: zero recursive RMDir anywhere, $INSTDIR only via explicit Delete + non-recursive RMDir", () => {
    for (const f of nsisFiles) {
      const c = code(read("src-tauri", "nsis", f));
      assert.doesNotMatch(c, /\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i, `${f}: no RMDir /r`);
      assert.doesNotMatch(c, /\bRMDir\s+\/r\s+"?\$INSTDIR/i, `${f}: never RMDir /r $INSTDIR`);
      for (const line of c.split("\n").filter((l) => /\bRMDir\b/i.test(l))) assert.match(line.trim(), /^RMDir (?:\/REBOOTOK )?"[^"]+"(?:\s*;.*)?$/i, `${f}: ${line.trim()}`);
      assert.doesNotMatch(c, /\bDelete\s+[^\n]*\*/i, `${f}: no wildcard deletes`);
    }
    const uninst = /Section Uninstall\n([\s\S]*?)\nSectionEnd/.exec(code(nsi))[1];
    assert.match(uninst, /RMDir "\$INSTDIR"\s*$/m, "install dir removed only when empty");
    assert.match(uninst, /Delete "\$INSTDIR\\\\\{\{this\.\[1\]\}\}"/, "resources deleted one explicit file at a time");
  });

  test("HARD SAFETY: %APPDATA%\\HivemindDesktop is never deleted (upgrade or uninstall)", () => {
    for (const f of nsisFiles) {
      const c = code(read("src-tauri", "nsis", f));
      for (const line of c.split("\n").filter((l) => /HivemindDesktop/i.test(l))) {
        assert.doesNotMatch(line, /\b(RMDir|Delete|DeleteRegKey)\b/i, `${f}: ${line.trim()}`);
      }
    }
    assert.match(code(nsi), /!define BUNDLEID "\{\{bundle_id\}\}"/);
    assert.notEqual(conf.identifier, "HivemindDesktop", "Tauri's optional app-data cleanup targets the bundle id folder, never the app's data folder");
  });

  test("pure ASCII, no personal paths / drive letters / third-party handles", () => {
    for (const f of nsisFiles) {
      const t = read("src-tauri", "nsis", f);
      assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(t), `${f}: ASCII only`);
      assert.doesNotMatch(t, /(?<![A-Za-z])[A-Za-z]:\\[A-Za-z]/, `${f}: no drive-letter paths`);
      assert.doesNotMatch(t, /github\.com\//i, f);
    }
  });
});

// ============================================================ 2. link endpoints
describe("2. smart-link endpoints (token-protected, argv-only launches)", () => {
  const TOKEN = "t".repeat(64);
  let app; let launches; let projDir; let projectId;
  const req = (method, url, body, { token = TOKEN } = {}) => fetch(app.url + url, {
    method, headers: { ...(token ? { "x-hivemind-token": token } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const post = (url, body, o) => req("POST", url, body, o);
  const get = (url, o) => req("GET", url, undefined, o);
  const q = (p, extra = {}) => new URLSearchParams({ path: p, ...extra }).toString();

  before(async () => {
    const root = tmp("links");
    projDir = path.join(root, "project");
    fs.mkdirSync(path.join(projDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(projDir, "shots"), { recursive: true });
    fs.writeFileSync(path.join(projDir, "src", "a.txt"), "hello\nworld\n");
    fs.writeFileSync(path.join(projDir, "shots", "ui.png"), PNG);
    fs.writeFileSync(path.join(projDir, "shots", "photo.jpeg"), JPG);
    fs.writeFileSync(path.join(projDir, "shots", "fake.png"), "not really a png");
    fs.writeFileSync(path.join(projDir, "shots", "notes.txt"), "text");
    for (const x of ["tool.exe", "run.bat", "boot.ps1", "go.cmd", "evil.exe."]) { try { fs.writeFileSync(path.join(projDir, x), "x"); } catch { /* "evil.exe." may be invalid on this FS */ } }
    fs.writeFileSync(path.join(projDir, "bin.dat"), Buffer.from([0x41, 0x00, 0x42]));
    fs.writeFileSync(path.join(projDir, "exact.txt"), "a".repeat(CONTENT_MAX_BYTES));
    fs.writeFileSync(path.join(projDir, "big.txt"), "a".repeat(CONTENT_MAX_BYTES + 1));
    const huge = path.join(projDir, "shots", "huge.png");
    fs.writeFileSync(huge, PNG); fs.truncateSync(huge, PREVIEW_MAX_BYTES + 1); // sparse: fast
    launches = [];
    app = await startServer({
      port: 0, dataDir: path.join(root, "data"), swarmStatePath: path.join(root, "swarm.json"), homeDir: root, accessToken: TOKEN, startScheduler: false,
      discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "no-telemetry", k)])),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      openLocal: async (cmd) => { launches.push(cmd); return { ok: true }; },
    });
    const r = await post("/api/projects", { name: "Proj", path: projDir });
    projectId = (await r.json()).id;
    fs.mkdirSync(path.join(root, "data", "attachments"), { recursive: true });
    fs.writeFileSync(path.join(root, "data", "attachments", "img_x1.png"), PNG);
  });
  after(async () => { await app?.close(); });

  test("every new endpoint requires the access token", async () => {
    for (const [m, u, b] of [["POST", "/api/open/external", { url: "https://example.com" }], ["POST", "/api/open/explorer", { path: "src/a.txt" }], ["POST", "/api/open/default", { path: "src/a.txt" }],
      ["GET", `/api/file/preview?${q("shots/ui.png")}`], ["GET", `/api/file/content?${q("src/a.txt")}`], ["POST", "/api/threads/thr_x/update", { pinned: true }], ["DELETE", "/api/projects/proj_x"]]) {
      assert.equal((await req(m, u, b, { token: null })).status, 401, `${m} ${u}`);
    }
    assert.equal(launches.length, 0);
  });

  test("POST /api/open/external: http(s) only -> rundll32 url.dll,FileProtocolHandler (no shell); everything else 400", async () => {
    const r = await post("/api/open/external", { url: "https://example.com/docs?q=1&b=2" });
    assert.equal(r.status, 200);
    assert.deepEqual(launches.pop(), openCommand("external", "https://example.com/docs?q=1&b=2"));
    for (const bad of ["javascript:alert(1)", "JAVASCRIPT:alert(1)", "file:///C:/Windows/notepad.exe", "cmd:calc", "data:text/html,x", "ftp://example.com", "vbscript:x", "//example.com", "https://", "http//x", "", " ", 42, null, "https://exa mple.com"]) {
      const res = await post("/api/open/external", { url: bad });
      assert.equal(res.status, 400, String(bad));
    }
    assert.equal(launches.length, 0, "nothing launched for rejected urls");
    if (process.platform === "win32") assert.deepEqual(openCommand("external", "https://a.dev/"), { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", "https://a.dev/"], verbatim: true });
  });

  test("POST /api/open/explorer: project-relative + absolute, /select for files, folder opens itself, 404 / 400 otherwise", async () => {
    let r = await post("/api/open/explorer", { path: "src/a.txt" });
    assert.equal(r.status, 200); assert.equal((await r.json()).kind, "file");
    assert.deepEqual(launches.pop(), openCommand("explorer", path.join(projDir, "src", "a.txt"), { isDir: false }));
    r = await post("/api/open/explorer", { path: path.join(projDir, "shots"), projectId });
    assert.equal((await r.json()).kind, "folder");
    assert.deepEqual(launches.pop(), openCommand("explorer", path.join(projDir, "shots"), { isDir: true }));
    assert.equal((await post("/api/open/explorer", { path: "src/missing.txt" })).status, 404);
    assert.equal((await post("/api/open/explorer", { path: "src/a.txt", projectId: "proj_nope" })).status, 404);
    for (const bad of [`${BS}${BS}attacker${BS}share`, "//attacker/share/x", "file://attacker/share/x.txt", "src/a.txt:stream", "src/*.txt", "", "javascript:x"]) {
      assert.equal((await post("/api/open/explorer", { path: bad })).status, 400, bad);
    }
    assert.equal(launches.length, 0);
    if (process.platform === "win32") {
      assert.deepEqual(openCommand("explorer", winPath("C", "p q", "x.png")), { file: "explorer.exe", args: [`/select,"${winPath("C", "p q", "x.png")}"`], verbatim: true });
      assert.deepEqual(openCommand("explorer", winPath("C", "dir"), { isDir: true }), { file: "explorer.exe", args: [`"${winPath("C", "dir")}"`], verbatim: true });
    }
  });

  test("POST /api/open/default: executables & scripts are 403 (even when they exist), documents open", async () => {
    for (const x of ["tool.exe", "run.bat", "boot.ps1", "go.cmd", "TOOL.EXE", "evil.exe.", "x.vbs", "x.lnk", "x.msi", "x.reg", "x.hta", "x.js", "x.scr", "x.com", "x.pif", "x.wsf", "x.jse", "x.vbe"]) {
      const res = await post("/api/open/default", { path: x });
      assert.equal(res.status, 403, x);
    }
    assert.equal(launches.length, 0, "nothing launched for blocked files");
    const r = await post("/api/open/default", { path: "src/a.txt" });
    assert.equal(r.status, 200);
    assert.deepEqual(launches.pop(), openCommand("default", path.join(projDir, "src", "a.txt")));
    assert.equal((await post("/api/open/default", { path: "nope.pdf" })).status, 404);
    if (process.platform === "win32") assert.deepEqual(openCommand("default", winPath("C", "a b", "r.pdf")), { file: "rundll32.exe", args: ["shell32.dll,ShellExec_RunDLL", `"${winPath("C", "a b", "r.pdf")}"`], verbatim: true });
  });

  test("GET /api/file/preview: real images only, exact Content-Type, 20 MB cap, ?token= works for <img>", async () => {
    let r = await get(`/api/file/preview?${q("shots/ui.png", { projectId })}`);
    assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/png"); assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);
    r = await fetch(`${app.url}/api/file/preview?${q("shots/photo.jpeg", { token: TOKEN })}`);
    assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "image/jpeg");
    r = await get(`/api/file/preview?${q("/api/attachments/img_x1.png")}`);
    assert.equal(r.status, 200, "chat attachments map into the data folder");
    assert.equal((await get(`/api/file/preview?${q("shots/notes.txt")}`)).status, 415, "non-image extension");
    assert.equal((await get(`/api/file/preview?${q("src/a.txt")}`)).status, 415);
    assert.equal((await get(`/api/file/preview?${q("shots/fake.png")}`)).status, 415, "bytes must really be an image");
    assert.equal((await get(`/api/file/preview?${q("shots/missing.png")}`)).status, 404);
    assert.equal((await get(`/api/file/preview?${q("shots/huge.png")}`)).status, 413);
    assert.equal((await get("/api/file/preview")).status, 400);
  });

  test("GET /api/file/content: UTF-8 text for 'Copy file contents', binary rejected, 256 KB cap", async () => {
    let r = await get(`/api/file/content?${q("src/a.txt", { projectId })}`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { path: path.join(projDir, "src", "a.txt"), name: "a.txt", size: 12, text: "hello\nworld\n" });
    r = await get(`/api/file/content?${q("exact.txt")}`);
    assert.equal(r.status, 200); assert.equal((await r.json()).text.length, CONTENT_MAX_BYTES);
    assert.equal((await get(`/api/file/content?${q("big.txt")}`)).status, 413);
    assert.equal((await get(`/api/file/content?${q("bin.dat")}`)).status, 415);
    assert.equal((await get(`/api/file/content?${q("src")}`)).status, 400, "folders have no contents");
    assert.equal((await get(`/api/file/content?${q("nope.txt")}`)).status, 404);
  });

  test("launchDesktop: GUI launchers only, argv (no shell), token stripped, windows NOT hidden", () => {
    assert.deepEqual([...GUI_LAUNCHERS], ["explorer.exe", "rundll32.exe", "open", "xdg-open"]);
    for (const bad of ["cmd.exe", "powershell.exe", "C:/x/explorer.exe", "sh", "node"]) assert.throws(() => launchDesktop(bad, []), /not a desktop launcher/, bad);
    const seen = [];
    const prev = process.env.HIVEMIND_ACCESS_TOKEN;
    process.env.HIVEMIND_ACCESS_TOKEN = "secret-token";
    try { launchDesktop("explorer.exe", ["/select,\"p\""], { verbatim: true, execFileImpl: (...a) => seen.push(a) }); }
    finally { if (prev === undefined) delete process.env.HIVEMIND_ACCESS_TOKEN; else process.env.HIVEMIND_ACCESS_TOKEN = prev; }
    const [file, args, o] = seen[0];
    assert.equal(file, "explorer.exe"); assert.deepEqual(args, ['/select,"p"']);
    assert.equal(o.windowsHide, false, "SW_HIDE would make Explorer / the default app open invisibly");
    assert.equal(o.windowsVerbatimArguments, true); assert.equal(o.shell, undefined);
    assert.ok(!Object.keys(o.env).some((k) => /^HIVEMIND_ACCESS_TOKEN$/i.test(k)) && !Object.values(o.env).includes("secret-token"), "token never reaches the child");
    const idx = read("server", "index.mjs");
    assert.match(idx, /launchDesktop\(cmd\.file, cmd\.args, \{ verbatim: cmd\.verbatim \}/);
    assert.doesNotMatch(idx, /from "node:child_process"/);
  });

  test("pure helpers: URL validation, path resolution, extension blocking, sniffing", () => {
    assert.equal(validateWebUrl("HTTPS://Example.com/a b".replace(" ", "%20")), "https://example.com/a%20b");
    assert.throws(() => validateWebUrl("javascript:alert(1)"), (e) => e.status === 400);
    assert.equal(effectiveExtension("evil.EXE. . "), ".exe");
    assert.ok(isBlockedExtension("a/b/c.Ps1") && !isBlockedExtension("notes.txt") && !isBlockedExtension("Makefile"));
    for (const x of [".exe", ".bat", ".cmd", ".com", ".msi", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".scr", ".pif", ".hta", ".reg", ".lnk"]) assert.ok(BLOCKED_EXTENSIONS.includes(x), x);
    assert.deepEqual(Object.keys(IMAGE_TYPES).sort(), [".bmp", ".gif", ".jpeg", ".jpg", ".png", ".svg", ".webp"]); // v1.2.18: + .bmp / .svg
    const base = tmp("resolve");
    assert.equal(resolveLocalPath("a/b.txt", { baseDir: base }), path.join(base, "a", "b.txt"));
    assert.equal(resolveLocalPath("/api/attachments/img_1.png", { attachmentsDir: base }), path.join(base, "img_1.png"));
    assert.equal(resolveLocalPath("file:///C:/x%20y/z.png", { platform: "win32" }).toLowerCase(), winPath("c", "x y", "z.png").toLowerCase());
    assert.throws(() => resolveLocalPath("a.txt"), (e) => e.status === 400 && /active project/.test(e.message));
    for (const bad of ["\\\\srv\\share", "//srv/share", "file://srv/share/x", "a\0b", "x?.txt", "mailto:a@b.c"]) assert.throws(() => resolveLocalPath(bad, { baseDir: base }), (e) => e.status === 400, bad);
    assert.ok(sniffImage(PNG, ".png") && sniffImage(JPG, ".jpg") && !sniffImage(Buffer.from("GIF89a"), ".png") && sniffImage(Buffer.from("GIF89a...."), ".gif"));
    assert.ok(sniffImage(Buffer.from("RIFF0000WEBPVP8 "), ".webp"));
    assert.ok(looksBinary(Buffer.from([1, 0, 2])) && !looksBinary(Buffer.from("text")));
    for (const pf of ["darwin", "linux"]) {
      for (const k of ["external", "explorer", "default"]) { const c = openCommand(k, "/tmp/x y.txt", { platform: pf }); assert.equal(c.verbatim, false); assert.ok(["open", "xdg-open"].includes(c.file)); }
    }
    assert.throws(() => openCommand("default", 'a"b'), (e) => e.status === 400);
    assert.throws(() => openCommand("shell", "x"), (e) => e.status === 400);
  });
});

// ============================================================ 3. thread & project CRUD
describe("3. thread & project context-menu actions (HTTP + persisted)", () => {
  let app; let root; let projA; let projB; let dirA;
  const opts = () => ({ dataDir: path.join(root, "data"), swarmStatePath: path.join(root, "swarm.json") });
  const req = async (method, url, body) => {
    const res = await fetch(app.url + url, { method, headers: body !== undefined ? { "content-type": "application/json" } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  before(async () => {
    root = tmp("crud");
    dirA = path.join(root, "a"); fs.mkdirSync(dirA); fs.writeFileSync(path.join(dirA, "keep.txt"), "keep");
    fs.mkdirSync(path.join(root, "b"));
    app = await startServer({ port: 0, ...opts(), homeDir: root, requireAuth: false, startScheduler: false,
      discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      openLocal: async () => ({ ok: true }) });
    projA = (await req("POST", "/api/projects", { name: "Alpha", path: dirA })).body;
    projB = (await req("POST", "/api/projects", { name: "Beta", path: path.join(root, "b") })).body;
  });
  after(async () => { await app?.close(); });
  const reload = () => new StateStore(opts());

  test("pin / unread / rename / archive / move project are validated and persisted", async () => {
    const t = (await req("POST", "/api/threads", { projectId: projA.id, title: "First" })).body;
    const u = `/api/threads/${t.id}/update`;
    let r = await req("POST", u, { pinned: true, unread: true });
    assert.equal(r.status, 200); assert.equal(r.body.pinned, true); assert.equal(r.body.unread, true);
    r = await req("POST", u, { title: "  Renamed thread  " }); assert.equal(r.body.title, "Renamed thread");
    r = await req("POST", u, { archived: true, unread: false }); assert.equal(r.body.archived, true);
    r = await req("POST", u, { projectId: projB.id }); assert.equal(r.body.projectId, projB.id);
    const saved = reload().getThread(t.id);
    assert.deepEqual({ pinned: saved.pinned, unread: saved.unread, archived: saved.archived, title: saved.title, projectId: saved.projectId }, { pinned: true, unread: false, archived: true, title: "Renamed thread", projectId: projB.id });
    r = await req("POST", u, { projectId: null }); assert.equal(r.body.projectId, null);
    for (const bad of [{ pinned: "yes" }, { title: "" }, { title: "a\nb" }, { projectId: "proj_nope" }, {}, { unread: 1 }, []]) assert.equal((await req("POST", u, bad)).status, 400, JSON.stringify(bad));
    assert.equal((await req("POST", "/api/threads/thr_missing/update", { pinned: true })).status, 404);
  });

  test("fork: full copy and upToMessageIndex (new ids, no imported-session link, messages independent)", async () => {
    const t = (await req("POST", "/api/threads", { projectId: projA.id, title: "Source" })).body;
    for (const [role, text] of [["user", "one"], ["queen", "two"], ["user", "three"]]) app.store.addMessage(t.id, { role, text, meta: { k: text } });
    app.store.updateThread(t.id, { importedFrom: "codex", importedKey: "codex:abc", resumeSessionId: "sess-1", pendingApproval: { id: "p" } });
    let r = await req("POST", `/api/threads/${t.id}/fork`, {});
    assert.equal(r.status, 201);
    const full = r.body;
    assert.equal(full.title, "Source (fork)"); assert.equal(full.forkedFrom, t.id); assert.equal(full.messageCount, 3); assert.equal(full.projectId, projA.id);
    assert.equal(full.importedKey, undefined); assert.equal(full.resumeSessionId, undefined); assert.equal(full.pendingApproval, undefined); assert.equal(full.importedFrom, "codex");
    const fm = app.store.getMessages(full.id); const sm = app.store.getMessages(t.id);
    assert.deepEqual(fm.map((m) => m.text), ["one", "two", "three"]);
    assert.ok(fm.every((m, i) => m.threadId === full.id && m.id !== sm[i].id));
    fm[0].meta.k = "changed"; assert.equal(sm[0].meta.k, "one", "deep-copied meta");
    r = await req("POST", `/api/threads/${t.id}/fork`, { upToMessageIndex: 1 });
    assert.deepEqual(app.store.getMessages(r.body.id).map((m) => m.text), ["one", "two"]);
    for (const bad of [3, -1, 1.5, "1"]) assert.equal((await req("POST", `/api/threads/${t.id}/fork`, { upToMessageIndex: bad })).status, 400, String(bad));
    assert.ok(reload().getThread(full.id), "fork persisted");
    assert.equal(app.store.findThreadByImportedKey("codex:abc").id, t.id, "import idempotency key still unique");
  });

  test("DELETE /api/threads/:id removes the thread and its messages", async () => {
    const t = (await req("POST", "/api/threads", { title: "Doomed" })).body;
    app.store.addMessage(t.id, { role: "user", text: "bye" });
    assert.equal((await req("DELETE", `/api/threads/${t.id}`)).status, 200);
    assert.equal(app.store.getThread(t.id), null);
    assert.equal(reload().state.messages[t.id], undefined);
    assert.equal((await req("GET", `/api/threads/${t.id}/messages`)).status, 404);
    assert.equal((await req("DELETE", `/api/threads/${t.id}`)).status, 404);
  });

  test("projects: pin / rename; DELETE removes from the list only (files untouched, threads kept unassigned)", async () => {
    let r = await req("POST", `/api/projects/${projA.id}/update`, { pinned: true, name: " Alpha 2 " });
    assert.equal(r.status, 200); assert.equal(r.body.pinned, true); assert.equal(r.body.name, "Alpha 2");
    for (const bad of [{ pinned: "no" }, { name: "" }, {}]) assert.equal((await req("POST", `/api/projects/${projA.id}/update`, bad)).status, 400);
    assert.equal((await req("POST", "/api/projects/proj_missing/update", { pinned: true })).status, 404);
    await req("POST", "/api/projects/active", { projectId: projA.id });
    const t = (await req("POST", "/api/threads", { projectId: projA.id, title: "Keep me" })).body;
    r = await req("DELETE", `/api/projects/${projA.id}`);
    assert.equal(r.status, 200); assert.equal(r.body.activeProjectId, projB.id); assert.ok(r.body.unassignedThreads >= 1);
    assert.ok(fs.existsSync(path.join(dirA, "keep.txt")), "files on disk are never deleted");
    const saved = reload();
    assert.equal(saved.getProject(projA.id), null);
    assert.equal(saved.getThread(t.id).projectId, null);
    assert.equal(saved.state.activeProjectId, projB.id);
    assert.equal((await req("DELETE", `/api/projects/${projA.id}`)).status, 404);
  });
});

// ============================================================ 4. render_utils links
describe("4. clickable link detection + escaping (render_utils.js)", () => {
  const kinds = (s) => extractLinks(s).map((l) => `${l.kind}:${l.target}`);

  test("web URLs, Windows paths, relative project files, image paths, file:/// links", () => {
    const img = winPath("C", "shots", "ui.png"); const doc = winPath("C", "proj", "notes.md");
    assert.deepEqual(kinds("see https://example.com/a?b=1&c=2."), ["web:https://example.com/a?b=1&c=2"]);
    assert.deepEqual(kinds(`open ${img} and ${doc}, then`), [`image:${img}`, `file:${doc}`]);
    assert.deepEqual(kinds("edit web/app.js:120 and `server/index.mjs` plus ./docs/x.md"), ["file:web/app.js", "file:server/index.mjs", "file:./docs/x.md"]);
    assert.deepEqual(kinds("[shot](shots/a.png) [readme](README.md) [spaced](<shots/a b.JPG>) [site](https://x.dev/w_(b))"), ["image:shots/a.png", "file:README.md", "image:shots/a b.JPG", "web:https://x.dev/w_(b)"]);
    assert.deepEqual(kinds("file:///C:/a%20b/c.webp"), [`image:${["C:", "a b", "c.webp"].join("/")}`]);
    assert.deepEqual(kinds("[att](/api/attachments/img_1.gif)"), ["image:/api/attachments/img_1.gif"]);
    assert.deepEqual(kinds("no links: e.g. and/or v1.2 1.5/2.0 TCP/IP km/h."), []);
    assert.equal(classifyLink("x.GIF").kind, "image");
    assert.equal(classifyLink("src/main.rs#L10-L20").target, "src/main.rs");
  });

  test("dangerous targets never become links", () => {
    for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<b>", "vbscript:x", "cmd:calc", "ms-settings:x", `${BS}${BS}srv${BS}share${BS}x.png`, "//srv/share/x.png", "file://srv/share/x.png", "a*.txt", "#top", "", "x\u0007y"]) {
      assert.equal(classifyLink(bad), null, bad);
    }
    assert.deepEqual(kinds("[x](javascript:alert(1)) [y](cmd:calc) [z](//evil/x.png)"), []);
    assert.doesNotMatch(renderInline("[x](javascript:alert(1))"), /<a /);
  });

  test("zero XSS: labels, targets and surrounding text are escaped exactly once", () => {
    const payloads = [
      `<img src=x onerror=alert(1)> https://e.com/<script>alert(1)</script>`,
      `[<img src=x onerror=alert(1)>](https://e.com/"onmouseover="x)`,
      `[ok](shots/"><svg onload=alert(1)>.png)`,
      `\`<b>code</b>\` **<i>bold</i>** "quotes" & 'single'`,
      `https://e.com/a"onclick="alert(1)`,
      `${winPath("C", "x")}"onload="alert(1).png`,
      `\uE0000\uE001 placeholder spoof \u0000`,
    ];
    for (const p of payloads) {
      const html = renderInline(p);
      const tags = [...html.matchAll(/<\/?([a-z]+)\b/gi)].map((m) => m[1].toLowerCase());
      assert.ok(tags.every((t) => ["a", "code", "b", "i"].includes(t)), `${p} -> ${html}`);
      for (const tag of html.match(/<[a-z][^>]*>/gi) || []) assert.doesNotMatch(tag, /\son[a-z]+=/i, `no event handler attribute inside a real tag: ${tag}`);
      assert.doesNotMatch(html, /<a [^>]*\shref=/, "links carry no href (a click can never navigate the app)");
      for (const m of html.matchAll(/data-href="([^"]*)"/g)) assert.doesNotMatch(m[1], /[<>"]/);
    }
    assert.equal(renderInline("a < b && c > d"), "a &lt; b &amp;&amp; c &gt; d");
    assert.equal(renderInline("**bold** and *it*"), "<b>bold</b> and <i>it</i>");
    assert.match(renderInline("**see https://e.com**"), /^<b>see <a [^>]+data-link-kind="web"[^>]*>https:\/\/e\.com<\/a><\/b>$/);
  });

  test("link markup: kinds, tooltips, keyboard focusable; helpers", () => {
    const h = renderInline("[Docs](https://e.com/x)");
    assert.match(h, /^<a class="lnk lnk-web" role="link" tabindex="0" data-link-kind="web" data-href="https:\/\/e\.com\/x" data-tip="Open in browser · https:\/\/e\.com\/x">Docs<\/a>$/);
    assert.match(renderInline("shots/a.png"), /data-link-kind="image"[^>]*data-tip="Preview image · shots\/a\.png"/);
    assert.match(renderInline("src/a.txt"), /data-link-kind="file"[^>]*data-tip="Open file · src\/a\.txt"/);
    assert.ok(looksLikeLinkTarget("src/a.rs") && !looksLikeLinkTarget("npm test") && !looksLikeLinkTarget("x.y"));
    assert.equal(baseName(winPath("C", "a", "b.png")), "b.png"); assert.equal(baseName("a/b/"), "b");
  });

  test("app.js renders every chat line through renderInline; image links follow Settings › Chat Links (v2.3; the full-window viewer is one choice)", () => {
    const app = read("web", "app.js"); const ru = read("web", "render_utils.js");
    // v1.2.3: md() delegates to render_utils.renderMarkdown; every paragraph line / list item still goes through renderInline
    assert.match(app, /const html = renderMarkdown\(text\);/);
    assert.match(ru, /out\.push\(`<p>\$\{para\.map\(\(l\) => renderInline\(l\)\)\.join\("<br>"\)\}<\/p>`\)/);
    assert.match(ru, /html: renderInline\(taskBox\(m\[3\]\)\)/);
    assert.doesNotMatch(app, /inline\(esc\(/, "old escape-then-regex path removed");
    assert.match(app, /<img class="att-img" src="\$\{esc\(withToken\(u\)\)\}" data-src="\$\{esc\(u\)\}"/);
    assert.match(ru, /<img class="att-img" src="\$\{esc\(imageSrc \? imageSrc\(a\.url\) : a\.url\)\}" data-src="\$\{esc\(a\.url\)\}"/);
    assert.match(app, /const link = e\.target\.closest\("\[data-link-kind\]"\);\s+if \(link\) \{ e\.preventDefault\(\); openLink\(link\.dataset\.linkKind, link\.dataset\.href, link\); return; \}/);
    assert.match(app, /const type = classifyLinkTarget\(kind, target\);\s+const action = linkClickAction\(S\.st\?\.settings, type\);/);
    assert.match(app, /if \(action === "lightbox"\) \{ openLightbox\(target, from\); return; \}/);
    assert.match(app, /if \(action === "explorer"\) \{ openExplorer\(target\); return; \}/);
  });

  test("Side Preview Panel markup + module (zoom / fit, filename + dimensions, Explorer / Default app / Close)", () => {
    const html = read("web", "index.html"); const sp = read("web", "side_preview.js"); const css = read("web", "styles.css");
    const chat = html.slice(html.indexOf('id="view-chat"'), html.indexOf("<!-- DIFFS -->"));
    for (const id of ['id="sidePreview"', 'id="spGrip"', 'id="spTitle"', 'id="spMeta"', 'id="spTools"', 'id="spBody"', 'data-sp="close"']) assert.ok(chat.includes(id), id);
    for (const k of ['data-sp="zout"', 'data-sp="fit"', 'data-sp="zin"', 'data-sp="explorer"', 'data-sp="default"', "naturalWidth} × ${img.naturalHeight}", 'data-sp="openthread"']) assert.ok(sp.includes(k), k);
    for (const s of [".side-preview {", "#view-chat.sp-open > .chat-scroll", ".ctx-menu {", ".ctx-item.danger", ".ctx-sub", ".lnk {", ".lnk-file", ".lnk-image", ".unread-dot", ".thread-archived-toggle"]) assert.ok(css.includes(s), s);
  });
});

// ============================================================ 5. context menus
describe("5. context menus: engine + every surface wired", () => {
  const rec = () => {
    const calls = [];
    const ctx = new Proxy({}, { get: (_, k) => (k === "projects" ? () => [{ id: "p1", name: "Alpha" }, { id: "p2", name: "Beta" }] : k === "isLocked" ? () => false : (...a) => calls.push([k, ...a])) });
    return { calls, ctx };
  };
  const labels = (items) => normalizeItems(items).map((i) => (i === SEPARATOR ? "-" : i.label));
  const find = (items, label) => normalizeItems(items).find((i) => i !== SEPARATOR && i.label === label);

  test("engine: normalize (hidden / separators / empty submenus), escaped markup, submenus, clamping", () => {
    assert.deepEqual(labels(["-", { label: "A" }, "-", "-", { label: "B", hidden: true }, { label: "C" }, "-"]), ["A", "-", "C"]);
    const empty = normalizeItems([{ label: "Sub", submenu: [{ label: "x", hidden: true }] }])[0];
    assert.equal(empty.disabled, true); assert.equal(empty.submenu, undefined);
    const html = menuHtml(normalizeItems([{ label: "<script>x</script>", icon: "<i>", hint: "Ctrl+<", danger: true }, "-", { label: "More", submenu: [{ label: "y" }] }, { label: "On", checked: true }, { label: "Off", disabled: true }]));
    assert.doesNotMatch(html, /<script>|<i>/);
    assert.match(html, /class="ctx-item danger" role="menuitem" data-i="0"/);
    assert.match(html, /<span class="ctx-hint">Ctrl\+&lt;<\/span>/);
    assert.match(html, /<div class="ctx-sep" role="separator"><\/div>/);
    assert.match(html, /class="ctx-item has-sub"[^>]*aria-haspopup="menu" aria-expanded="false"[\s\S]*?<span class="ctx-sub" aria-hidden="true">›<\/span>/);
    assert.match(html, /role="menuitemcheckbox"[^>]*aria-checked="true"/);
    assert.match(html, /class="ctx-item disabled"[^>]*aria-disabled="true"/);
    assert.deepEqual(clampToViewport(990, 700, 200, 300, 1000, 800), { x: 794, y: 494 });
    assert.deepEqual(clampToViewport(-5, -5, 100, 100, 1000, 800), { x: 6, y: 6 });
    const src = read("web", "context_menu.js");
    for (const s of ['k === "Escape"', 'k === "ArrowDown"', 'k === "ArrowRight"', 'k === "ArrowLeft"', 'k === "Enter"', '"pointerdown"', 'addEventListener("blur"', 'addEventListener("resize"', "parentRect.left - r.width"]) assert.ok(src.includes(s), s);
  });

  test("threads: full menu, Move to project › and Copy › submenus, every action routed", () => {
    const { calls, ctx } = rec();
    const t = { id: "thr_1", title: "Chat", projectId: "p1", pinned: false, unread: false, archived: false };
    const items = threadMenu(t, ctx);
    assert.deepEqual(labels(items), ["Open", "Split into side pane", "-", "Pin", "Mark as unread", "Rename", "Fork thread", "Move to project", "Copy", "Export as Markdown", "Copy Catch-Up for Antigravity", "-", "Archive", "Delete"]);
    assert.deepEqual(labels(threadMenu({ ...t, pinned: true, unread: true, archived: true }, ctx)).filter((l) => /^(Pin|Unpin|Mark as|Archive|Unarchive)\b/.test(l)), ["Unpin", "Mark as read", "Unarchive"]);
    const move = find(items, "Move to project").submenu;
    assert.deepEqual(labels(move), ["Alpha", "Beta", "-", "No project"]);
    assert.ok(move[0].checked && move[0].disabled && !move[1].disabled);
    assert.deepEqual(labels(find(items, "Copy").submenu), ["Thread name", "Thread ID", "Project name"]);
    assert.equal(find(items, "Delete").danger, true);
    assert.deepEqual(normalizeItems(items).filter((i) => i.hint).map((i) => [i.label, i.hint]), [["Rename", "F2"]], "only shortcuts that really exist are hinted");
    assert.match(read("web", "app.js"), /if \(e\.key !== "F2"[\s\S]{0,400}renameThread\(t\)/);
    for (const l of ["Open", "Split into side pane", "Pin", "Mark as unread", "Rename", "Fork thread", "Archive", "Delete"]) find(items, l).action();
    move[1].action(); move[3].action();
    for (const it of find(items, "Copy").submenu) it.action();
    assert.deepEqual(calls.map((c) => [c[0], c[2] ?? null]), [
      ["openThread", null], ["splitThread", null], ["updateThread", { pinned: true }], ["updateThread", { unread: true }], ["renameThread", null], ["forkThread", null],
      ["updateThread", { archived: true }], ["deleteThread", null], ["updateThread", { projectId: "p2" }], ["updateThread", { projectId: null }],
      ["copy", "thread name"], ["copy", "thread ID"], ["copy", "project name"],
    ]);
    assert.deepEqual(calls.filter((c) => c[0] === "copy").map((c) => c[1]), ["Chat", "thr_1", "Alpha"]);
  });

  test("projects, file links, images, web links, messages, bees, dock panels", () => {
    const { calls, ctx } = rec();
    const p = { id: "p1", name: "Alpha", path: winPath("C", "work", "alpha"), pinned: false };
    assert.deepEqual(labels(projectMenu(p, ctx)), ["New chat in project", "Pin project", "Open in File Explorer", "Project settings", "Copy path", "-", "Remove project"]);
    assert.equal(find(projectMenu({ ...p, pinned: true }, ctx), "Unpin project").label, "Unpin project");
    assert.equal(find(projectMenu(p, ctx), "Remove project").danger, true);
    find(projectMenu(p, ctx), "Open in File Explorer").action();
    assert.deepEqual(calls.pop(), ["openExplorer", p.path, "p1"]);

    const f = fileLinkMenu("src/app.js", ctx);
    assert.deepEqual(labels(f), ["Show in Explorer", "Open in Default app", "Attach as context", "-", "Copy"]);
    assert.deepEqual(labels(find(f, "Copy").submenu), ["Copy path", "Copy filename", "Copy file contents"]);
    find(f, "Copy").submenu[1].action(); assert.deepEqual(calls.pop(), ["copy", "app.js", "filename"]);
    find(f, "Copy").submenu[2].action(); assert.deepEqual(calls.pop(), ["copyFileContents", "src/app.js"]);
    find(f, "Attach as context").action(); assert.deepEqual(calls.pop(), ["attachContext", "src/app.js"]);
    assert.equal(find(f, "Open in Default app").disabled, true, ".js scripts are never opened");
    assert.equal(find(fileLinkMenu("docs/a.md", ctx), "Open in Default app").disabled, false);
    for (const x of ["a.exe", "b.BAT", "c.ps1", "d.cmd", "e.exe."]) assert.ok(blockedForOpen(x), x);

    const im = imageMenu("shots/a.png", ctx);
    assert.deepEqual(labels(im), ["Open in Side Panel", "Annotate / Sketch in side panel", "Open in File Explorer", "Open in Default app", "Attach as context", "-", "Copy path", "Save as…"]);
    find(im, "Open in Side Panel").action(); assert.deepEqual(calls.pop(), ["openSidePanel", "shots/a.png"]);
    find(im, "Annotate / Sketch in side panel").action(); assert.deepEqual(calls.pop(), ["annotateSidePanel", "shots/a.png"]); // v1.2.18 Wave 3
    find(im, "Save as…").action(); assert.deepEqual(calls.pop(), ["saveImage", "shots/a.png"]);

    const w = webLinkMenu("https://e.com/", ctx);
    assert.deepEqual(labels(w), ["Open in Browser", "Open in Built-in Browser", "Copy link"]); // v1.2.22
    find(w, "Open in Browser").action(); assert.deepEqual(calls.pop(), ["openExternal", "https://e.com/"]);

    // v2.2 Read aloud joined the message menu (shown whenever ctx.readAloud exists and the message has text)
    assert.deepEqual(labels(messageMenu({ text: "hi", index: 2 }, ctx)), ["Copy message", "Read aloud", "Quote into composer", "-", "Fork thread from here"]);
    const mm = messageMenu({ text: "hi", index: 2, code: "npm test" }, ctx);
    assert.deepEqual(labels(mm), ["Copy code block", "Copy message", "Read aloud", "Quote into composer", "-", "Fork thread from here"]);
    find(mm, "Read aloud").action(); assert.deepEqual(calls.pop(), ["readAloud", "idx_2", "hi"]);
    assert.ok(!labels(messageMenu({ text: "   ", index: 2 }, ctx)).includes("Read aloud"), "nothing to read on an empty message");
    find(mm, "Copy code block").action(); assert.deepEqual(calls.pop(), ["copy", "npm test", "code block"]);
    find(mm, "Quote into composer").action(); assert.deepEqual(calls.pop(), ["quote", "hi"]);
    find(mm, "Fork thread from here").action(); assert.deepEqual(calls.pop(), ["forkFrom", 2]);

    assert.deepEqual(labels(beeMenu({ id: "w1", status: "working", task: "t" }, ctx)), ["Inspect bee", "Steer / Follow-up", "Stop bee", "-", "Copy bee ID", "Copy summary"]);
    assert.deepEqual(labels(beeMenu({ id: "w2", status: "queued" }, ctx)), ["Inspect bee", "Steer / Follow-up", "Cancel bee", "-", "Copy bee ID", "Copy summary"]);
    assert.deepEqual(labels(beeMenu({ id: "w3", status: "done", summary: "ok" }, ctx)), ["Inspect bee", "-", "Copy bee ID", "Copy summary"]);
    assert.equal(find(beeMenu({ id: "w4", status: "failed" }, ctx), "Copy summary").disabled, true);
    find(beeMenu({ id: "w1", status: "working" }, ctx), "Stop bee").action(); assert.equal(calls.pop()[0], "stopBee");

    assert.deepEqual(labels(panelMenu("bees", ctx)), ["Pop out window ↗", "Lock Layout", "Close panel", "-", "Dock closed (edge tab)", "Collapse to strip", "Show docked panels", "Undo layout", "-", "Reset Layout"]); // v1.2.3 dock items
    const locked = panelMenu("bees", { ...ctx, isLocked: () => true, setLocked: (...a) => calls.push(["setLocked", ...a]) });
    assert.equal(find(locked, "Unlock Layout").label, "Unlock Layout"); assert.equal(find(locked, "Close panel").disabled, true);
    find(locked, "Unlock Layout").action(); assert.deepEqual(calls.pop(), ["setLocked", false]);
    find(panelMenu("bees", ctx), "Pop out window ↗").action(); assert.deepEqual(calls.pop(), ["popout", "bees"]);
  });

  test("client & server executable block-lists are identical", () => {
    assert.deepEqual([...BLOCKED_OPEN_EXTENSIONS], [...BLOCKED_EXTENSIONS]);
  });

  test("app.js registers a provider for every surface (specific selectors first) with real actions behind them", () => {
    const app = read("web", "app.js");
    const order = ['.register("[data-link-kind]"', '.register("img.att-img"', '.register("#chatList .msg[data-mi]"', '.register("#threadList li[data-id]"', '.register("#threadList li.proj-group[data-proj-id]"', '.register("#bees .bz-card[data-id]"', 'ctxMenu.register(".dock-head"'];
    const idx = order.map((s) => app.indexOf(s));
    assert.ok(idx.every((i) => i > 0), JSON.stringify(idx));
    assert.deepEqual([...idx].sort((a, b) => a - b), idx, "links / images before messages before lists");
    for (const fn of ["threadMenu(t, menuCtx)", "projectMenu(p, menuCtx)", "beeMenu(w, menuCtx)", "panelMenu(id, menuCtx)", "messageMenu({ id: readMsgKey(S.threadId, idx, m), text: m.text", "webLinkMenu(t, menuCtx)", "imageMenu(t, menuCtx)", "fileLinkMenu(t, menuCtx)"]) assert.ok(app.includes(fn), fn);
    for (const ep of ["`/api/threads/${encodeURIComponent(t.id)}/update`", "`/api/threads/${encodeURIComponent(t.id)}/fork`", "apiDelete(`/api/threads/${encodeURIComponent(t.id)}`)",
      "`/api/projects/${encodeURIComponent(p.id)}/update`", "apiDelete(`/api/projects/${encodeURIComponent(p.id)}`)", '"/api/open/external"', '"/api/open/explorer"', '"/api/open/default"', "`/api/file/content?${linkQuery(p)}`", "`/api/file/preview?${linkQuery(t)}`"]) assert.ok(app.includes(ep), ep);
    assert.match(app, /closePanel: \(id\) => dock\.close\(id\)/);
    assert.match(read("web", "flex_dock.js"), /close\(id\) \{ return PANEL_IDS\.includes\(id\) && !fixedTree \? apply\(\{ kind: "remove", panel: id \}\) : false; \}/);
    // sidebar: pinned first, unread dot, archived hidden behind "Archived (N)"
    assert.match(read("web", "sidebar_tree.js"), /Number\(Boolean\(b\.pinned\)\) - Number\(Boolean\(a\.pinned\)\)/); // v1.2.18 merged sidebar model
    assert.match(read("web", "sidebar_tree.js"), /const archived = list\.filter\(\(t\) => t && t\.archived\)/); // v1.2.18 merged sidebar model
    assert.match(app, /Archived \(\$\{archived\.length\}\)/);
    assert.match(app, /<span class="unread-dot" aria-label="Unread"><\/span>/);
  });

  test("this suite is part of npm test; zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.scripts.test, /tests\/v122_menus_links\.test\.mjs/);
    assert.ok(!pkg.dependencies && !pkg.devDependencies);
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  });
});
