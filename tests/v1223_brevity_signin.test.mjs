// v1.2.23:
//  - Crisp default Queen Bee brevity (3-6 short bullets, ~40-120 words, user rules override);
//  - Interactive native terminal sign-in (POST /api/setup/signin) for Qwen Code, Claude Code (`claude auth login`),
//    GitHub Copilot (`copilot login`), Codex (`codex login`), Antigravity (`agy login`), and OpenCode (`opencode auth login`).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QUEEN_FORMAT, buildQueenContext } from "../server/orchestrator.mjs";
import { SIGNIN_LAUNCH_CMDS, buildSignInLaunch, launchSignInTerminal } from "../server/terminal.mjs";
import { buildProviders } from "../server/discovery.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { rmDirRetry } from "../scripts/boot_probe.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("v1.2.23 unit: Queen Bee default brevity contract", () => {
  test("QUEEN_FORMAT asks for short plain-English bullets that still carry the practical delivery items", () => {
    assert.match(QUEEN_FORMAT, /short, direct and scannable plain-English bullets/);
    assert.match(QUEEN_FORMAT, /clickable GitHub repo\/release URL \(if pushed\)/);
    assert.match(QUEEN_FORMAT, /installer filepath on disk/);
    assert.match(QUEEN_FORMAT, /full-window proof screenshot links \(\.png\/\.jpg only\)/);
    assert.match(QUEEN_FORMAT, /exact test tally/);
    assert.match(QUEEN_FORMAT, /UNVERIFIED — needs <step>/);
    assert.match(QUEEN_FORMAT, /one clear next step/);
    assert.match(QUEEN_FORMAT, /multi-heading essays/i);
    assert.doesNotMatch(QUEEN_FORMAT, /18 words|2-4 tiny/);
  });

  test("buildQueenContext carries the brevity rule on fresh and resumed turns and honors user rules override", () => {
    const base = { protocol: "normal", routerState: { providers: {}, order: [], safety: {} }, project: null, messages: [] };
    const fresh = buildQueenContext({ ...base, resuming: false });
    const resumed = buildQueenContext({ ...base, resuming: true });
    assert.match(fresh, /REPLY_TO_USER is for a busy human: short plain-English bullets/);
    assert.match(fresh, /exact test tally, "UNVERIFIED — needs <step>"/);
    assert.doesNotMatch(fresh, /<=18 words|2-4 tiny/);
    assert.match(fresh, /user rules section \(when present\) overrides these defaults/i);
    assert.match(resumed, /REPLY_TO_USER stays short plain-English bullets plus the delivery items that apply \(URL, filepath, \.png\/\.jpg proof, test tally, UNVERIFIED — needs <step>, next step\)/);
    assert.ok(Buffer.byteLength(resumed) <= 1200, `resumed context ${Buffer.byteLength(resumed)} bytes`);
  });
});

describe("v1.2.23 unit: interactive native sign-in launch specs (Windows / macOS / Linux)", () => {
  test("SIGNIN_LAUNCH_CMDS uses the exact non-TUI OAuth subcommands for claude / copilot / codex / agy / opencode and interactive qwen", () => {
    assert.deepEqual([...SIGNIN_LAUNCH_CMDS.claude.args], ["auth", "login"]);
    assert.deepEqual([...SIGNIN_LAUNCH_CMDS.copilot.args], ["login"]);
    assert.deepEqual([...SIGNIN_LAUNCH_CMDS.codex.args], ["login"]);
    assert.deepEqual([...SIGNIN_LAUNCH_CMDS.agy.args], ["login"]);
    assert.deepEqual([...SIGNIN_LAUNCH_CMDS.qwen.args], []);
    assert.deepEqual([...SIGNIN_LAUNCH_CMDS.opencode.args], ["auth", "login"]);
    assert.throws(() => buildSignInLaunch("rm", "/bin/rm"), /unsupported sign-in CLI/);
    assert.throws(() => buildSignInLaunch("qwen", "bad\npath"), /invalid CLI binary path/);
  });

  test("Windows: resolves npm .cmd Node shims directly to node + script, passes all paths via env (zero interpolation), strips token & NO_COLOR", () => {
    const fakeShim = "C:\\demo\\npm\\qwen.cmd";
    const fakeScript = path.resolve("C:\\demo\\npm", "node_modules\\@qwen-code\\qwen-code\\cli-entry.js");
    const shimBody = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@qwen-code\\qwen-code\\cli-entry.js" %*\r\n';
    const spec = buildSignInLaunch("qwen", fakeShim, {
      platform: "win32",
      env: { PATH: "C:\\Windows", HIVEMIND_ACCESS_TOKEN: "secret-tok", HIVEMIND_EXEC_HELPER: "C:\\helper.exe", NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb" },
      resolveOptions: {
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        readFile: () => shimBody,
        exists: (p) => path.normalize(p) === path.normalize(fakeScript),
      },
    });
    assert.equal(spec.mode, "external");
    assert.equal(spec.file, "powershell.exe");
    assert.ok(spec.args.includes("-WindowStyle") && spec.args.includes("Hidden"), "outer launcher is hidden");
    assert.ok(spec.args.some((a) => /-EncodedCommand/.test(a)), "inner console uses static base64 script");
    // Path / args NEVER appear in the outer command string — only in env vars
    assert.ok(!spec.args.join(" ").includes("qwen.cmd") && !spec.args.join(" ").includes("cli-entry.js"));
    assert.equal(spec.env.HMD_SIGNIN_EXE, "C:\\Program Files\\nodejs\\node.exe");
    assert.deepEqual(JSON.parse(spec.env.HMD_SIGNIN_ARGS), [fakeScript]);
    assert.equal(spec.env.HMD_SIGNIN_TITLE, "Hivemind — Sign in to Qwen Code");
    assert.equal(spec.env.HIVEMIND_ACCESS_TOKEN, undefined);
    assert.equal(spec.env.HIVEMIND_EXEC_HELPER, undefined);
    assert.equal(spec.env.NO_COLOR, undefined);
    assert.equal(spec.env.FORCE_COLOR, undefined);
    assert.equal(spec.env.TERM, undefined);
    assert.equal(spec.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  });

  test("Windows: direct .exe (claude / codex) and non-Node .cmd keep exact executable + login args", () => {
    const cl = buildSignInLaunch("claude", "C:\\Program Files\\Claude\\claude.exe", { platform: "win32", env: {} });
    assert.equal(cl.env.HMD_SIGNIN_EXE, "C:\\Program Files\\Claude\\claude.exe");
    assert.deepEqual(JSON.parse(cl.env.HMD_SIGNIN_ARGS), ["auth", "login"]);

    const bat = buildSignInLaunch("copilot", "C:\\tools\\copilot.cmd", {
      platform: "win32", env: {},
      resolveOptions: { readFile: () => "@echo off\r\nC:\\tools\\real-copilot.exe %*\r\n", exists: () => false },
    });
    assert.equal(bat.env.HMD_SIGNIN_EXE, "C:\\tools\\copilot.cmd");
    assert.deepEqual(JSON.parse(bat.env.HMD_SIGNIN_ARGS), ["login"]);
  });

  test("macOS uses argv-only osascript (no string interpolation); Linux uses discovered terminal or returns null fallback", () => {
    const mac = buildSignInLaunch("qwen", "/opt/homebrew/bin/qwen", { platform: "darwin", env: {} });
    assert.equal(mac.file, "osascript");
    assert.deepEqual(mac.args.slice(-2), ["--", "/opt/homebrew/bin/qwen"]);

    const lin = buildSignInLaunch("copilot", "/usr/bin/copilot", {
      platform: "linux", env: {},
      which: (name) => (name === "gnome-terminal" ? "/usr/bin/gnome-terminal" : null),
    });
    assert.equal(lin.file, "/usr/bin/gnome-terminal");
    assert.deepEqual(lin.args, ["--", "/usr/bin/copilot", "login"]);

    const headless = buildSignInLaunch("qwen", "/usr/bin/qwen", { platform: "linux", env: {}, which: () => null });
    assert.equal(headless, null, "headless Linux with no terminal emulator signals built-in fallback");
  });

  test("launchSignInTerminal spawns via spawnHidden (windowsHide: true, no reapTree) and fires onExit once on close", () => {
    let seen = null;
    const child = new EventEmitter();
    child.pid = 7788;
    child.unref = () => {};
    let exited = 0;
    const r = launchSignInTerminal("qwen", "C:\\demo\\qwen.exe", {
      platform: "win32", env: { HIVEMIND_ACCESS_TOKEN: "tok" },
      spawnImpl: (file, args, opts) => { seen = { file, args, opts }; return child; },
      onExit: (ev) => { exited++; assert.equal(ev.cli, "qwen"); assert.equal(ev.exitCode, 0); },
    });
    assert.equal(r.ok, true); assert.equal(r.mode, "external"); assert.equal(r.pid, 7788);
    assert.equal(seen.opts.windowsHide, true);
    assert.equal(seen.opts.env.HIVEMIND_ACCESS_TOKEN, undefined);
    child.emit("close", 0);
    child.emit("error", new Error("late"));
    assert.equal(exited, 1, "onExit fires at most once");
  });
});

describe("v1.2.23 server: POST /api/setup/signin route & auto-recheck on window exit", () => {
  let demo;
  let qwenSigned = false;
  const launched = [];
  const call = (p, body, { token = demo.app.accessToken } = {}) => fetch(demo.url + p, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "x-hivemind-token": token } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  const qwenOf = async () => (await (await fetch(`${demo.url}/api/providers`, { headers: { "x-hivemind-token": demo.app.accessToken } })).json()).providers.find((p) => p.id === "qwen");

  before(async () => {
    const discover = async (_settings, { telemetry = null, authFailedClis = null } = {}) => {
      const clis = {
        claude: { cli: "claude", found: true, path: "/fake/claude", verified: true, available: true, status: "ok" },
        codex: { cli: "codex", found: true, path: "/fake/codex", verified: true, available: true, status: "ok" },
        agy: { cli: "agy", found: true, path: "/fake/agy", verified: true, available: true, status: "ok" },
        qwen: { cli: "qwen", found: true, path: "/fake/qwen", verified: true, available: true, status: "ok" },
        copilot: { cli: "copilot", found: false, path: null, verified: false, available: false, status: "not_found" },
      };
      const exists = (f) => qwenSigned && String(f).endsWith("oauth_creds.json");
      const providers = buildProviders({
        clis, local: {},
        env: { CLAUDE_CODE_OAUTH_TOKEN: "x", CODEX_API_KEY: "x" },
        home: "/fake/home", platform: "linux", exists, telemetry, authFailedClis,
      });
      return { at: Date.now(), clis, local: {}, providers };
    };
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["acme-web-app"] },
      serverOptions: {
        requireAuth: true,
        discover,
        launchSignIn: (cli, binPath, { onExit }) => {
          launched.push({ cli, binPath, onExit });
          return { ok: true, mode: "external", cli, label: SIGNIN_LAUNCH_CMDS[cli].label, command: SIGNIN_LAUNCH_CMDS[cli].display, pid: 9001 };
        },
      },
    });
  });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("POST /api/setup/signin validates auth, JSON, allow-list, and installed binary", async () => {
    assert.equal((await call("/api/setup/signin", { cli: "qwen" }, { token: null })).status, 401);
    assert.equal((await call("/api/setup/signin", { cli: "powershell" })).status, 400);
    assert.equal((await call("/api/setup/signin", { cli: "copilot" })).status, 404, "not installed -> 404");
  });

  test("POST /api/setup/signin launches the discovered binary and auto-rechecks when the window closes", async () => {
    assert.equal((await qwenOf()).needsSignIn, true);
    const res = await call("/api/setup/signin", { cli: "qwen" });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.ok, true); assert.equal(j.mode, "external"); assert.equal(j.cli, "qwen");
    assert.equal(launched.at(-1).binPath, "/fake/qwen");

    // Simulate user finishing sign-in and closing the native terminal window:
    qwenSigned = true;
    launched.at(-1).onExit();
    const t0 = Date.now();
    while (Date.now() - t0 < 5000 && (await qwenOf()).needsSignIn) await sleep(30);
    const afterQwen = await qwenOf();
    assert.equal(afterQwen.needsSignIn, false);
    assert.equal(afterQwen.available, true);
  });
});

describe("v1.2.23 static wiring & privacy", () => {
  test("web/app.js uses real OAuth login commands and calls /api/setup/signin with built-in terminal fallback", () => {
    const app = read("web", "app.js");
    assert.match(app, /claude: \["Claude Code", "claude auth login"\]/);
    assert.match(app, /copilot: \["Copilot", "copilot login"\]/);
    assert.match(app, /api\("\/api\/setup\/signin", \{ cli \}\)/);
    assert.match(app, /r\.fallback !== "terminal"/);
  });
  test("no personal paths in the new test file", () => {
    assert.doesNotMatch(read("tests", "v1223_brevity_signin.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});
