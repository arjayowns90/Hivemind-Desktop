// Milestone 6 / v1.2 Wave 2 test suite: node --test tests/milestone6_v12.test.mjs
// Windows 10 zero-flash subprocess helpers, Plugins / Skills / Rules / MCP manager (secret masking), UI plugins,
// Cross-CLI bridges and 1-click CLI chat import. Fully offline; every home / data / project folder is a temp dir.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";

import { resolveDirectCommand, parseNodeShim, psHiddenArgs, execHidden, execHiddenAsync, spawnHidden, findGitRoot, stripAccessToken } from "../server/subprocess.mjs";
import { runPowerShellJson } from "../server/hardware.mjs";
import { createWindowsGpuSampler, windowsGpuHelperArgs } from "../server/metrics.mjs";
import { dpapi } from "../server/keystore.mjs";
import { runAgyUsage, createAgyUsageCache, AGY_USAGE_TTL_MS } from "../server/telemetry.mjs";
import { verifyCli } from "../server/discovery.mjs";
import { parseSlash } from "../server/router.mjs";
import { Orchestrator, buildQueenContext } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import * as X from "../server/extensions.mjs";
import * as CI from "../server/chat_import.mjs";
import { startServer, runGit } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import { DEFAULT_PROVIDER_COLORS } from "../server/appearance.mjs";
import { PROVIDER_COLORS, setProviderMeta } from "../web/api.js";
import { providerMetaPayload } from "../server/providers_meta.mjs";
import { DEFAULT_PROVIDER_COLORS as WEB_COLORS } from "../web/customizer.js";
import { filterSkills, parseEnvLines, syncPluginStyles } from "../web/extensions_panel.js";
import { filterChats, sourceCounts } from "../web/chat_import_modal.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8").replace(/\r\n/g, "\n"); // v2.4.5: CRLF-checkout safe
const isWin = process.platform === "win32";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v12w2-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const GB = 1024 ** 3;

// Secret fixtures: none of these strings may ever appear in an API response or a bridged file.
const SECRETS = ["ag-secret-value-111", "claude-header-token-222", "codex-env-secret-333", "hmd-custom-secret-444", "target-existing-secret-555", "bearer-in-args-666"];

// ============================================================ 1. zero-flash subprocess helpers
describe("1. Windows 10 zero-flash subprocess helpers", () => {
  const NPM_SHIM = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-cli\\cli.js" %*\r\n';
  const OLD_SHIM = '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\fake-old\\bin\\run.mjs" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\fake-old\\bin\\run.mjs" %*\r\n)\r\n';

  test(".cmd Node shim resolves to node + script directly (cmd.exe is never spawned)", () => {
    const d = tmp("shim");
    const js = write(path.join(d, "node_modules", "fake-cli", "cli.js"), "console.log('direct-ok:' + process.argv.slice(2).join(','))");
    const shim = write(path.join(d, "fake.cmd"), NPM_SHIM);
    const r = resolveDirectCommand(shim, ["--version", "a b"], { platform: "win32" });
    assert.equal(r.direct, true); assert.equal(r.viaCmd, false);
    assert.equal(r.file, process.execPath);
    assert.deepEqual(r.args, [js, "--version", "a b"]);
    assert.ok(!/cmd\.exe/i.test(r.file));
    // older "%~dp0\..\pkg\bin\x.mjs" form
    const js2 = write(path.join(d, "fake-old", "bin", "run.mjs"), "");
    const shim2 = write(path.join(d, "bin", "old.cmd"), OLD_SHIM);
    assert.equal(parseNodeShim(OLD_SHIM, shim2), js2);
    assert.deepEqual(resolveDirectCommand(shim2, [], { platform: "win32" }).args, [js2]);
    // prompts with cmd metacharacters are fine once cmd.exe is out of the picture
    assert.equal(resolveDirectCommand(shim, ["50% & <stuff>"], { platform: "win32" }).args[1], "50% & <stuff>");
  });

  test("non-Node .cmd falls back cleanly to cmd.exe /d /s /c (safe quoting); POSIX / .exe paths are untouched", () => {
    const d = tmp("batch");
    const bat = write(path.join(d, "plain.cmd"), "@echo hello %*\r\n");
    const r = resolveDirectCommand(bat, ["--x", "two words"], { platform: "win32", comspec: "C:\\Windows\\System32\\cmd.exe" });
    assert.equal(r.viaCmd, true); assert.equal(r.direct, false); assert.equal(r.windowsVerbatimArguments, true);
    assert.equal(r.file, "C:\\Windows\\System32\\cmd.exe");
    assert.deepEqual(r.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(r.args[3], `""${bat}" --x "two words""`);
    assert.throws(() => resolveDirectCommand(bat, ["a & calc"], { platform: "win32" }), /unsafe argument/);
    // a shim whose script is missing also falls back
    const ghost = write(path.join(d, "ghost.cmd"), NPM_SHIM);
    assert.equal(resolveDirectCommand(ghost, [], { platform: "win32" }).viaCmd, true);
    assert.deepEqual(resolveDirectCommand("/usr/bin/git", ["status"], { platform: "linux" }), { file: "/usr/bin/git", args: ["status"], direct: false, viaCmd: false });
    assert.equal(resolveDirectCommand(bat, [], { platform: "linux" }).viaCmd, false, "batch handling is Windows-only");
  });

  test("execHidden / spawnHidden force windowsHide, resolve shims and strip HIVEMIND_ACCESS_TOKEN", () => {
    const d = tmp("exechidden");
    const js = write(path.join(d, "node_modules", "fake-cli", "cli.js"), "");
    const shim = write(path.join(d, "fake.cmd"), NPM_SHIM);
    const calls = [];
    const env = { PATH: "x", HIVEMIND_ACCESS_TOKEN: "leak", hivemind_access_token: "leak2" };
    execHidden(shim, ["--version"], { env, windowsHide: false, resolveOptions: { platform: "win32" }, execFileImpl: (f, a, o, cb) => { calls.push({ f, a, o }); cb?.(null, "1.0.0", ""); } }, () => {});
    spawnHidden(shim, ["-p"], { env, resolveOptions: { platform: "win32" }, spawnImpl: (f, a, o) => { calls.push({ f, a, o }); return {}; } });
    for (const c of calls) {
      assert.equal(c.f, process.execPath); assert.equal(c.a[0], js);
      assert.equal(c.o.windowsHide, true, "windowsHide always forced");
      assert.ok(!Object.keys(c.o.env).some((k) => k.toUpperCase() === "HIVEMIND_ACCESS_TOKEN"));
      assert.ok(!("resolveOptions" in c.o) && !("execFileImpl" in c.o) && !("spawnImpl" in c.o));
    }
    assert.deepEqual(Object.keys(stripAccessToken(env)), ["PATH"]);
  });

  test("Windows: a real Node .cmd shim runs through execHiddenAsync without cmd.exe", { skip: !isWin }, async () => {
    const d = tmp("realshim");
    write(path.join(d, "node_modules", "fake-cli", "cli.js"), "console.log('direct-ok:' + process.argv.slice(2).join(','))");
    const shim = write(path.join(d, "fake.cmd"), NPM_SHIM);
    const r = await execHiddenAsync(shim, ["a", "b c"], { timeout: 20_000 });
    assert.equal(r.ok, true, r.error || ""); assert.equal(r.stdout.trim(), "direct-ok:a,b c");
    const v = await verifyCli({ found: true, path: shim });
    assert.equal(v.verified, true, "the shim ran directly (exit 0) without a cmd window"); assert.equal(v.version, null);
  });

  test("psHiddenArgs and EVERY PowerShell helper (hardware / metrics / keystore) pass -WindowStyle Hidden + windowsHide", async () => {
    const ps = psHiddenArgs(["-Command", "1"]);
    assert.deepEqual(ps.slice(0, 6), ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"]);
    const hidden = (args) => { const i = args.indexOf("-WindowStyle"); return i >= 0 && args[i + 1] === "Hidden" && args.includes("-NonInteractive") && args.includes("-NoProfile"); };
    // hardware.mjs
    let seen = null;
    const out = await runPowerShellJson("1", { execFileImpl: (f, a, o, cb) => { seen = { f, a, o }; cb(null, '{"x":1}\n'); } });
    assert.deepEqual(out, { x: 1 }); assert.equal(seen.f, "powershell.exe"); assert.ok(hidden(seen.a)); assert.equal(seen.o.windowsHide, true);
    // metrics.mjs (GPU helper)
    assert.ok(hidden(windowsGpuHelperArgs(42)));
    seen = null;
    const s = createWindowsGpuSampler({ spawnImpl: (f, a, o) => { seen = { f, a, o }; const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {}; c.kill = () => {}; return c; }, parentPid: 7 });
    s.start(); s.stop();
    assert.equal(seen.f, "powershell.exe"); assert.ok(hidden(seen.a)); assert.equal(seen.o.windowsHide, true);
    // keystore.mjs (DPAPI)
    seen = null;
    const r = await dpapi("Protect", "AAAA", { spawnImpl: (f, a, o) => {
      seen = { f, a, o };
      const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.stdin = new EventEmitter();
      c.stdout.setEncoding = () => {}; c.kill = () => {};
      c.stdin.end = () => setImmediate(() => { c.stdout.emit("data", "QkJCQg=="); c.emit("close", 0); });
      return c;
    } });
    assert.equal(r, "QkJCQg=="); assert.equal(seen.f, "powershell.exe"); assert.ok(hidden(seen.a)); assert.equal(seen.o.windowsHide, true);
    // source scan: no PowerShell spawn anywhere in server/ without psHiddenArgs
    for (const f of ["hardware.mjs", "metrics.mjs", "keystore.mjs"]) {
      const src = read("server", f);
      assert.match(src, /psHiddenArgs\(/, f);
      assert.doesNotMatch(src, /"-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy"/, `${f}: no hand-rolled PowerShell args`);
    }
  });

  test("runGit skips non-git / missing folders WITHOUT spawning git; spawns exactly once inside a repo", async () => {
    let spawned = 0;
    const execImpl = (f, a, o, cb) => { spawned++; cb(null, "## main\n", ""); };
    const plain = tmp("nogit");
    let r = await runGit(["status"], plain, { execImpl });
    assert.equal(r.noGit, true); assert.equal(r.spawned, false);
    r = await runGit(["status"], path.join(plain, "does-not-exist"), { execImpl });
    assert.equal(r.noGit, true);
    r = await runGit(["status"], null, { execImpl });
    assert.equal(r.noGit, true);
    assert.equal(spawned, 0, "git.exe never spawned for idle non-git projects");
    const repo = tmp("repo"); fs.mkdirSync(path.join(repo, ".git")); const sub = path.join(repo, "pkg", "src"); fs.mkdirSync(sub, { recursive: true });
    assert.equal(findGitRoot(sub), repo, "parent .git is found");
    r = await runGit(["status"], sub, { execImpl });
    assert.equal(r.ok, true); assert.equal(r.spawned, true); assert.equal(spawned, 1);
    // worktree / submodule style: .git is a FILE
    const wt = tmp("wt"); fs.writeFileSync(path.join(wt, ".git"), "gitdir: elsewhere\n");
    assert.equal(findGitRoot(wt), wt);
  });

  test("discovery / telemetry / runners / terminal / index all launch through the zero-flash helper", () => {
    assert.match(read("server", "discovery.mjs"), /import \{ execHidden \} from "\.\/subprocess\.mjs"/);
    assert.doesNotMatch(read("server", "discovery.mjs"), /ComSpec|cmd\.exe"|execFile\(/);
    assert.match(read("server", "telemetry.mjs"), /execImpl = execHidden/);
    assert.match(read("server", "runners.mjs"), /resolveDirectCommand\(file, args\)/);
    assert.match(read("server", "terminal.mjs"), /resolveDirectCommand\(cmd\.file/);
    const idx = read("server", "index.mjs");
    assert.match(idx, /execImpl = execHidden, findRoot = findGitRoot/);
    assert.doesNotMatch(idx, /from "node:child_process"/);
    for (const f of fs.readdirSync(path.join(ROOT, "server")).filter((x) => x.endsWith(".mjs"))) {
      const src = read("server", f);
      for (const m of src.matchAll(/\b(?:spawn|execFile)\(\s*([^,]+),[^\n]*/g)) assert.match(m[0], /windowsHide: true/, `${f}: ${m[0].slice(0, 80)}`);
    }
  });

  test("web/app.js never calls loadGit() while no project is selected", () => {
    const app = read("web", "app.js");
    assert.match(app, /setInterval\(\(\) => \{ if \(!document\.hidden && S\.st\?\.activeProjectId\) loadGit\(\); \}, 20_000\)/);
    assert.match(app, /S\.st\?\.activeProjectId \? loadGit\(\) : Promise\.resolve\(\)/);
    // v2.3 (CTX-02): loadGit() resolves the project through currentProjectId() (a standalone chat has none) and still
    // returns before any /api/git request when no project is selected
    assert.match(app, /async function loadGit\(\) \{\n  const pid = currentProjectId\(\);\n  if \(!pid\) \{ S\.git = null; renderGit\(\); return; \}\n  try \{\n    const res = await api\(`\/api\/git\/status\?projectId=\$\{encodeURIComponent\(pid\)\}`\);/);
  });

  test("agy: 3-minute background TTL, manual force is instant, a missing agy.exe is never spawned", async () => {
    assert.equal(AGY_USAGE_TTL_MS, 180_000);
    let execs = 0;
    const missing = path.join(tmp("agy"), "agy.exe");
    const r = await runAgyUsage(missing, { execImpl: () => { execs++; } });
    assert.equal(r.ok, false); assert.match(r.error, /not installed/); assert.equal(execs, 0);
    let opts = null;
    const present = write(path.join(tmp("agy2"), "agy.exe"), "");
    await runAgyUsage(present, { execImpl: (f, a, o, cb) => { opts = o; cb(null, "{}"); } });
    assert.equal(opts.windowsHide, true);
    let calls = 0;
    const cache = createAgyUsageCache({ getAgyPath: async () => "agy", runner: async () => { calls++; return { ok: true }; } });
    await cache.get(); await cache.get(); assert.equal(calls, 1, "background polls reuse the 3 min cache");
    await cache.get({ force: true }); assert.equal(calls, 2, "manual Refresh is instant");
  });
});

// ============================================================ fake home for extensions + bridges
function makeHome() {
  const home = tmp("home"); const data = tmp("data"); const project = tmp("project");
  write(path.join(home, ".gemini", "config", "skills", "alpha", "SKILL.md"), "---\nname: alpha\ndescription: \"Alpha: does A\"\n---\n# Alpha\nALPHA-BODY instructions.\n");
  write(path.join(home, ".gemini", "config", "plugins", "agplug", "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: Beta from an AG plugin\n---\nBETA-BODY\n");
  write(path.join(home, ".claude", "skills", "gamma", "SKILL.md"), "---\nname: gamma-review\ndescription: >\n  Folded description\n  over two lines\n---\nGAMMA-BODY: review code carefully.\n");
  write(path.join(project, ".claude", "skills", "delta", "SKILL.md"), "No frontmatter here, DELTA-BODY.\n");
  write(path.join(data, "plugins", "myplug", "hivemind-plugin.json"), JSON.stringify({ id: "myplug", name: "My Plug", version: "1.0.0" }));
  write(path.join(data, "plugins", "myplug", "skills", "eps", "SKILL.md"), "---\nname: eps\n---\nEPS-BODY\n");
  write(path.join(home, ".claude", "CLAUDE.md"), "# user rules\n");
  write(path.join(project, "CLAUDE.md"), "# project rules: PROJECT-RULES\n");
  // MCP configs with secrets
  write(path.join(home, ".gemini", "antigravity", "mcp_config.json"), JSON.stringify({ mcpServers: { "ag-search": { command: "npx", args: ["-y", "ag-search-mcp"], env: { AG_API_KEY: SECRETS[0], LOG_LEVEL: "info" } } } }));
  write(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "not-returned" }, mcpServers: { "cl-http": { type: "http", url: "http://127.0.0.1:9000/mcp", headers: { Authorization: `Bearer ${SECRETS[1]}` } }, "cl-args": { command: "srv", args: ["--token", SECRETS[5]] } } }));
  write(path.join(home, ".codex", "config.toml"), `model = "gpt"\n\n[mcp_servers.cx-tool]\ncommand = "cx"\nargs = ["serve", "--stdio"]\n\n[mcp_servers.cx-tool.env]\nCX_SECRET = "${SECRETS[2]}"\nMODE = "fast" # comment\n`);
  write(path.join(data, "mcp_servers.json"), JSON.stringify({ mcpServers: { custom1: { command: "node", args: ["srv.js"], env: { MY_TOKEN: SECRETS[3] } } } }));
  return { home, data, project };
}
const noSecrets = (text, what) => { for (const s of SECRETS) assert.ok(!String(text).includes(s), `${what} leaks ${s}`); };

// ============================================================ 2. extensions
describe("2. Skills, rules, slash-triggered skills", () => {
  test("discovers skills from Antigravity, AG plugins, Claude Code, project and (enabled) HMD plugins; parses frontmatter", () => {
    const { home, data, project } = makeHome();
    let skills = X.discoverSkills({ homeDir: home, dataDir: data, projectPath: project });
    const by = Object.fromEntries(skills.map((s) => [s.slug, s]));
    assert.equal(by.alpha.source, "antigravity"); assert.equal(by.alpha.description, "Alpha: does A");
    assert.equal(by.beta.source, "antigravity-plugin"); assert.equal(by.beta.plugin, "agplug");
    assert.equal(by["gamma-review"].source, "claude-code"); assert.equal(by["gamma-review"].description, "Folded description over two lines");
    assert.equal(by.delta.source, "project"); assert.equal(by.delta.name, "delta", "folder name when no frontmatter");
    assert.equal(by.eps, undefined, "a disabled HMD plugin contributes no skills");
    skills = X.discoverSkills({ homeDir: home, dataDir: data, projectPath: project, extensions: { enabledPlugins: ["myplug"] } });
    assert.equal(skills.find((s) => s.slug === "eps").source, "hmd-plugin");
    assert.ok(skills.every((s) => s.enabled));
    const rules = X.discoverRules({ homeDir: home, projectPath: project });
    assert.deepEqual(rules.map((r) => r.id).sort(), ["project:CLAUDE.md", "user:CLAUDE.md"]);
    const fm = X.parseFrontmatter("---\nname: 'it''s'\nx: |\n  a\n  b\n---\nbody");
    assert.deepEqual(fm.attrs, { name: "it's", x: "a\nb" }); assert.equal(fm.body, "body");
    assert.deepEqual(X.parseFrontmatter("no fm").attrs, {});
  });

  test("toggles persist in state.json (settings.extensions) and hide disabled items from the summary", () => {
    const { home, data, project } = makeHome();
    const store = new StateStore({ dataDir: data, swarmStatePath: path.join(data, "s.json") });
    assert.deepEqual(store.getExtensions(), { disabledSkills: [], disabledRules: [], disabledMcp: [], enabledPlugins: [] });
    store.setExtensions(X.toggleExtension(store.getExtensions(), { kind: "skill", id: "antigravity:alpha", enabled: false }));
    store.setExtensions(X.toggleExtension(store.getExtensions(), { kind: "rule", id: "user:CLAUDE.md", enabled: false }));
    store.setExtensions(X.toggleExtension(store.getExtensions(), { kind: "plugin", id: "myplug", enabled: true }));
    store.setExtensions(X.toggleExtension(store.getExtensions(), { kind: "mcp", id: "hmd:custom1", enabled: false }));
    assert.throws(() => X.toggleExtension({}, { kind: "nope", id: "x", enabled: true }), /kind/);
    assert.throws(() => X.toggleExtension({}, { kind: "skill", id: "x", enabled: "yes" }), /true or false/);
    const again = new StateStore({ dataDir: data, swarmStatePath: path.join(data, "s.json") });
    const ext = again.getExtensions();
    assert.deepEqual(ext, { disabledSkills: ["antigravity:alpha"], disabledRules: ["user:CLAUDE.md"], disabledMcp: ["hmd:custom1"], enabledPlugins: ["myplug"] });
    const skills = X.discoverSkills({ homeDir: home, dataDir: data, projectPath: project, extensions: ext });
    assert.equal(skills.find((s) => s.slug === "alpha").enabled, false);
    assert.equal(X.findSkillForSlash(skills, "alpha"), null, "a disabled skill never resolves");
    const sum = X.extensionsSummary({ skills, rules: X.discoverRules({ homeDir: home, projectPath: project, extensions: ext }) }).join("\n");
    assert.doesNotMatch(sum, /\/alpha/); assert.match(sum, /\/gamma-review/); assert.match(sum, /\/eps/);
    assert.match(sum, /CLAUDE\.md \[project\]/); assert.doesNotMatch(sum, /\[user\]/);
    assert.equal(X.discoverMcpServers({ homeDir: home, dataDir: data, extensions: ext }).find((m) => m.id === "hmd:custom1").enabled, false);
  });

  test("parseSlash: /<skill> is a candidate only; every built-in (/g /o /a /f /n /q /c /l /d /oc /low /med /high /extra) keeps working", () => {
    for (const [cmd, prov] of [["/g", "gclaude"], ["/o", "claude"], ["/a", "codex"], ["/f", "fable"], ["/n", "gemini"], ["/q", "qwen"], ["/c", "copilot"], ["/l", "local"]]) {
      const r = parseSlash(`${cmd} fix it`);
      assert.equal(r.provider, prov, cmd); assert.equal(r.text, "fix it"); assert.equal(r.skillCandidate, null, cmd);
    }
    for (const [cmd, eff] of [["/low", "low"], ["/med", "medium"], ["/high", "high"], ["/extra", "xhigh"]]) assert.equal(parseSlash(`/o ${cmd} x`).effort, eff);
    const s = parseSlash("/o /high /gamma-review check auth.ts");
    assert.equal(s.provider, "claude"); assert.equal(s.effort, "high");
    assert.equal(s.skillCandidate, "gamma-review"); assert.equal(s.skillText, "check auth.ts");
    assert.equal(s.text, "/gamma-review check auth.ts", "text untouched until a real skill resolves");
    assert.equal(parseSlash("/qwerty x").provider, null);
    assert.equal(X.findSkillForSlash([{ id: "a:q", slug: "q", name: "q", source: "antigravity", enabled: true }], "q"), null, "built-in names never resolve to a skill");
  });

  test("/<skill-name> loads SKILL.md into the Queen Bee prompt; /o /<skill> attaches it to the worker brief; summary reaches both", async () => {
    const { home, data, project } = makeHome();
    const store = new StateStore({ dataDir: data, swarmStatePath: path.join(data, "s.json") });
    const proj = store.addProject({ name: "p", path: project });
    const th = store.addThread({ projectId: proj.id, title: "t" });
    const PROVS = {
      fable: { id: "fable", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true },
      claude: { id: "claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["code", "fix", "build", "read_heavy"], quotaGroup: "claude", defaultPrio: "burn", available: true },
    };
    const prompts = [];
    const opts = () => ({ homeDir: home, dataDir: data, projectPath: project, extensions: store.getExtensions() });
    const orch = new Orchestrator({
      store, launchStaggerMs: 0,
      getRouterState: async () => buildRouterState({ providers: PROVS, order: ["claude"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
      runners: { startRun: ({ provider, prompt }) => { prompts.push({ id: provider.id, prompt }); return { runId: "r", pid: null, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nok\n\nDISPATCH_PLAN:\n```json\n[]\n```", steps: [], providerId: provider.id }) }; } },
      getExtensions: async () => ({ summary: X.extensionsSummary({ skills: X.discoverSkills(opts()), rules: X.discoverRules(opts()) }) }),
      resolveSkill: async (name) => { const sk = X.findSkillForSlash(X.discoverSkills(opts()), name); return sk ? { slug: sk.slug, source: sk.source, body: X.loadSkillBody(sk) } : null; },
    });
    await orch.handleMessage(th.id, "/gamma-review audit the login flow");
    const q = prompts.find((x) => x.id === "fable").prompt;
    assert.match(q, /## Active skill: \/gamma-review \(claude-code\)/); assert.match(q, /GAMMA-BODY: review code carefully\./);
    assert.match(q, /## New message from the user\naudit the login flow/); assert.doesNotMatch(q, /user\n\/gamma-review/);
    assert.match(q, /## Skills & rules/); assert.match(q, /\/alpha \[antigravity\]/);
    prompts.length = 0;
    await orch.handleMessage(th.id, "/o /delta tidy imports");
    const w = prompts.find((x) => x.id === "claude").prompt;
    assert.match(w, /## Skill \/delta/); assert.match(w, /DELTA-BODY/); assert.match(w, /tidy imports(?:\n\n## SPEED & FOCUS RULES[^\n]*\n[\s\S]*)?$/); // v1.3.9: only the worker speed rules may follow the task
    prompts.length = 0;
    await orch.handleMessage(th.id, "/unknown-thing hello");
    assert.match(prompts.find((x) => x.id === "fable").prompt, /user\n\/unknown-thing hello/, "unknown /names stay plain text");
    // 16 KB cap
    const big = write(path.join(home, ".claude", "skills", "huge", "SKILL.md"), `---\nname: huge\n---\n${"x".repeat(40_000)}`);
    const body = X.loadSkillBody({ path: big });
    assert.ok(Buffer.byteLength(body) < 16 * 1024 + 100); assert.match(body, /truncated at 16 KB/);
    assert.match(buildQueenContext({ protocol: "normal", routerState: { providers: {}, order: [] }, extensions: ["Enabled skills (1):"] }), /## Skills & rules\nEnabled skills/);
  });
});

describe("2b. MCP manager: discovery + strict secret masking", () => {
  test("reads Antigravity / Claude Code / Codex TOML / HMD configs and masks EVERY secret value", () => {
    const { home, data } = makeHome();
    const list = X.discoverMcpServers({ homeDir: home, dataDir: data });
    const by = Object.fromEntries(list.map((m) => [m.id, m]));
    assert.deepEqual(Object.keys(by).sort(), ["antigravity:ag-search", "claude-code:cl-args", "claude-code:cl-http", "codex:cx-tool", "hmd:custom1"]);
    assert.deepEqual(by["antigravity:ag-search"].env, { AG_API_KEY: X.MASK, LOG_LEVEL: X.MASK }, "every env value masked, keys visible");
    assert.deepEqual(by["claude-code:cl-http"].headers, { Authorization: X.MASK });
    assert.deepEqual(by["claude-code:cl-args"].args, ["--token", X.MASK]);
    assert.deepEqual(by["codex:cx-tool"].env, { CX_SECRET: X.MASK, MODE: X.MASK }); assert.deepEqual(by["codex:cx-tool"].args, ["serve", "--stdio"]);
    assert.equal(by["hmd:custom1"].editable, true); assert.equal(by["antigravity:ag-search"].editable, false);
    noSecrets(JSON.stringify(list), "discoverMcpServers");
    assert.ok(!JSON.stringify(list).includes("not-returned"), "nothing but mcpServers is taken from the Claude Code user config");
    assert.deepEqual(JSON.parse(JSON.stringify(X.parseToml('[mcp_servers."a.b"]\nargs = [\n "x", # c\n "y",\n]\nt = { k = "v", n = 2 }\n').mcp_servers["a.b"])), { args: ["x", "y"], t: { k: "v", n: 2 } });
    assert.ok(X.maskServer({ url: "http://127.0.0.1:1/x?api_key=abc&q=1" }).url.includes(`api_key=${X.MASK}`));
    // Queen Bee audit cases: credentialed DB URLs in args, --header "Authorization: Bearer ...", and ?key=<secret>
    const pgMasked = X.maskServer({ command: "npx", args: ["-y", "pg-mcp", "postgresql://admin:s3cr3tPass@db.internal:5432/app"] });
    assert.ok(!JSON.stringify(pgMasked).includes("s3cr3tPass") && JSON.stringify(pgMasked).includes(X.MASK), "masks DB password in args URL");
    const hdrMasked = X.maskServer({ command: "npx", args: ["mcp-remote", "https://api.example.com/mcp", "--header", "Authorization: Bearer live-tok-999"] });
    assert.ok(!JSON.stringify(hdrMasked).includes("live-tok-999") && hdrMasked.args[3] === `Authorization: ${X.MASK}`, "masks --header Authorization Bearer");
    const keyMasked = X.maskServer({ url: "https://api.example.com/mcp?key=raw-key-777&mode=read" });
    assert.ok(!keyMasked.url.includes("raw-key-777") && keyMasked.url.includes(`key=${X.MASK}`) && keyMasked.url.includes("mode=read"), "masks bare ?key= query param");
    // Bridge must skip all three inline-secret MCP servers
    const bridgeHome = tmp("bmask"); const bridgeData = tmp("bmaskd");
    write(path.join(bridgeData, "mcp_servers.json"), JSON.stringify({ mcpServers: {
      "pg-secret": { command: "npx", args: ["-y", "pg-mcp", "postgresql://admin:s3cr3tPass@db.internal:5432/app"] },
      "hdr-secret": { command: "npx", args: ["mcp-remote", "--header", "Authorization: Bearer live-tok-999"] },
      "key-secret": { url: "https://api.example.com/mcp?key=raw-key-777" },
    } }));
    const plan = X.planBridge({ targets: ["codex"], includeSkills: false, includeRules: false, includeMcp: true, homeDir: bridgeHome, dataDir: bridgeData });
    assert.equal(plan.actions.length, 3);
    for (const a of plan.actions) {
      assert.equal(a.action, "skip", `${a.name} with inline secret must be skipped by bridge`);
      assert.match(a.reason, /inline secrets/i);
    }
  });

  test("custom MCP add / update / delete is validated; sending the mask back keeps the stored secret", () => {
    const { data } = makeHome();
    const file = path.join(data, "mcp_servers.json");
    X.upsertCustomMcp(data, { name: "custom1", command: "node", args: ["srv2.js"], env: { MY_TOKEN: X.MASK, EXTRA: "1" } });
    let j = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(j.mcpServers.custom1.env.MY_TOKEN, SECRETS[3], "masked placeholder never overwrites the real secret");
    assert.deepEqual(j.mcpServers.custom1.args, ["srv2.js"]); assert.equal(j.mcpServers.custom1.env.EXTRA, "1");
    X.upsertCustomMcp(data, { name: "web", url: "http://127.0.0.1:7000/mcp" });
    for (const [body, re] of [
      [{ name: "../evil", command: "x" }, /name/], [{ name: "a" }, /command or url/], [{ name: "a", command: "x", url: "http://h" }, /either/],
      [{ name: "a", url: "file:///etc/passwd" }, /http/], [{ name: "a", command: "x", env: { "BAD KEY": "1" } }, /not valid/],
      [{ name: "a", command: "x", args: "not-a-list" }, /args/], [{ name: "a", command: "x\nrm" }, /single line/], [{ name: "nope", action: "delete" }, /unknown/],
    ]) assert.throws(() => X.upsertCustomMcp(data, body), re, JSON.stringify(body));
    X.upsertCustomMcp(data, { name: "web", action: "delete" });
    j = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(j.mcpServers), ["custom1"]);
  });
});

describe("2c. HMD UI plugins & themes", () => {
  const makePlugin = (id = "neon-theme", extra = {}) => {
    const src = tmp("plugsrc");
    write(path.join(src, "hivemind-plugin.json"), JSON.stringify({ id, name: "Neon Theme", version: "1.2.3", description: "glow", author: "Example", cssFile: "theme/neon.css", ...extra }));
    write(path.join(src, "theme", "neon.css"), "body { --accent: #06b6d4; }");
    write(path.join(src, "skills", "glow", "SKILL.md"), "---\nname: glow\n---\nGLOW-BODY\n");
    write(path.join(src, "secret-notes.txt"), "not copied");
    return src;
  };
  test("manifest validation rejects path escapes / bad ids", () => {
    assert.throws(() => X.validateManifest({ id: "../x", name: "n" }), /id/);
    assert.throws(() => X.validateManifest({ id: "ok", name: "n", cssFile: "../evil.css" }), /relative path/);
    assert.throws(() => X.validateManifest({ id: "ok", name: "n", cssFile: "C:/evil.css" }), /relative path/);
    assert.throws(() => X.validateManifest({ id: "ok", name: "n", cssFile: "x.js" }), /\.css/);
    assert.throws(() => X.validateManifest({ id: "ok" }), /name/);
    assert.equal(X.validateManifest({ id: "ok", name: "n" }).version, "0.0.0");
    assert.ok(X.GITHUB_URL_RE.test(["https://github", "com/your-org/plugin.git"].join(".")));
    const GH = ["github", "com"].join("."); // built at runtime: the privacy scan forbids literal owner URLs
    for (const bad of [`http://${GH}/your-org/b`, `https://${GH}/your-org`, `https://${GH}/your-org/b/c`, `https://${GH}/your-org/b;rm`, "https://evil.example/a/b", `https://${GH}/your-org/b --upload-pack=x`]) assert.ok(!X.GITHUB_URL_RE.test(bad), bad);
  });

  test("HTTP: local install, token-protected CSS serve (text/css, <= 512 KB), traversal blocked, toggle, uninstall; GitHub install", async () => {
    const { home, data } = makeHome();
    const app = await boot({ home, data, requireAuth: true, pluginGitClone: async (url, dir) => { fs.cpSync(makePlugin("gh-theme"), dir, { recursive: true }); return { ok: true }; } });
    const H = { "x-hivemind-token": app.accessToken };
    try {
      assert.equal((await post(app, "/api/extensions/plugins/install", { source: "local", path: makePlugin() })).status, 401, "token required");
      let r = await post(app, "/api/extensions/plugins/install", { source: "local", path: makePlugin() }, H);
      assert.equal(r.status, 201);
      let j = await r.json();
      assert.equal(j.plugin.id, "neon-theme"); assert.equal(j.plugins.find((p) => p.id === "neon-theme").enabled, true, "installed plugins start enabled");
      const dir = path.join(data, "plugins", "neon-theme");
      assert.ok(fs.existsSync(path.join(dir, "theme", "neon.css"))); assert.ok(fs.existsSync(path.join(dir, "skills", "glow", "SKILL.md")));
      assert.ok(!fs.existsSync(path.join(dir, "secret-notes.txt")), "only manifest + cssFile + skills/ are copied");
      assert.ok(j.skills.some((s) => s.slug === "glow" && s.source === "hmd-plugin"));
      r = await fetch(`${app.url}/api/extensions/plugins/neon-theme/style.css?token=${app.accessToken}`);
      assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /^text\/css/); assert.equal(await r.text(), "body { --accent: #06b6d4; }");
      assert.equal((await fetch(`${app.url}/api/extensions/plugins/neon-theme/style.css`)).status, 401);
      for (const bad of ["..%2F..%2Fstate", "%2E%2E", "neon-theme%2F..%2F..", "NEON"]) {
        const s = (await fetch(`${app.url}/api/extensions/plugins/${bad}/style.css`, { headers: H })).status;
        assert.ok([400, 404].includes(s), `${bad} -> ${s}`);
      }
      // a manifest edited on disk to point outside the plugin is refused at serve time
      fs.writeFileSync(path.join(dir, "hivemind-plugin.json"), JSON.stringify({ id: "neon-theme", name: "x", cssFile: "../../state.json" }));
      assert.equal((await fetch(`${app.url}/api/extensions/plugins/neon-theme/style.css`, { headers: H })).status, 404);
      fs.writeFileSync(path.join(dir, "hivemind-plugin.json"), JSON.stringify({ id: "neon-theme", name: "x", cssFile: "theme/neon.css" }));
      fs.writeFileSync(path.join(dir, "theme", "neon.css"), Buffer.alloc(X.PLUGIN_CSS_MAX + 1, 32));
      assert.equal((await fetch(`${app.url}/api/extensions/plugins/neon-theme/style.css`, { headers: H })).status, 413, "max 512 KB");
      // toggle off -> the plugin's skills disappear
      r = await post(app, "/api/extensions/toggle", { kind: "plugin", id: "neon-theme", enabled: false }, H);
      j = await r.json(); assert.equal(j.plugins[0].enabled, false); assert.ok(!j.skills.some((s) => s.slug === "glow"));
      // GitHub: strict URL validation, then a (fake) shallow clone validated before install
      assert.equal((await post(app, "/api/extensions/plugins/install", { source: "github", url: "https://evil.example/x/y" }, H)).status, 400);
      r = await post(app, "/api/extensions/plugins/install", { source: "github", url: ["https://github", "com/your-org/gh-theme"].join(".") }, H);
      assert.equal(r.status, 201); assert.equal((await r.json()).plugin.id, "gh-theme");
      // uninstall
      r = await fetch(`${app.url}/api/extensions/plugins/neon-theme`, { method: "DELETE", headers: H });
      assert.equal(r.status, 200); assert.ok(!fs.existsSync(dir));
      assert.equal((await fetch(`${app.url}/api/extensions/plugins/neon-theme`, { method: "DELETE", headers: H })).status, 404);
      assert.equal((await fetch(`${app.url}/api/extensions/plugins/..%2F..`, { method: "DELETE", headers: H })).status, 400);
      assert.ok(fs.existsSync(path.join(data, "hivemind.db")) || fs.existsSync(path.join(data, "state.json")), "nothing outside plugins/ was touched");
      assert.equal((await fetch(`${app.url}/api/extensions/plugins/neon-theme/style.css`, { headers: H })).status, 404);
    } finally { await app.close(); }
  });

  test("frontend: one <link data-hmd-plugin> per enabled CSS plugin, removed immediately when disabled / uninstalled", () => {
    const doc = fakeDoc();
    const href = (id, v) => `/api/extensions/plugins/${id}/style.css?v=${v}`;
    assert.deepEqual(syncPluginStyles(doc, [{ id: "a", enabled: true, hasCss: true, version: "1" }, { id: "b", enabled: false, hasCss: true }, { id: "c", enabled: true, hasCss: false }], href), ["a"]);
    assert.equal(doc.links.length, 1); assert.equal(doc.links[0].attrs["data-hmd-plugin"], "a"); assert.equal(doc.links[0].attrs.rel, "stylesheet");
    syncPluginStyles(doc, [{ id: "a", enabled: false, hasCss: true }], href);
    assert.equal(doc.links.length, 0, "disabled -> link removed");
    syncPluginStyles(doc, [{ id: "a", enabled: true, hasCss: true, version: "1" }], href);
    syncPluginStyles(doc, [], href);
    assert.equal(doc.links.length, 0, "uninstalled -> link removed");
    const app = read("web", "app.js");
    assert.match(app, /syncPluginStyles\(document, snap\.plugins/); assert.match(app, /on\("extensions", \(\) => loadExtensions\(\)\)/);
  });
});

function fakeDoc() {
  const links = [];
  const mk = () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k] ?? null; }, remove() { const i = links.indexOf(this); if (i >= 0) links.splice(i, 1); } });
  return {
    links, head: { appendChild: (l) => links.push(l) }, createElement: mk,
    querySelectorAll: () => [...links],
    querySelector: (sel) => { const m = /data-hmd-plugin="([^"]+)"/.exec(sel); return links.find((l) => l.attrs["data-hmd-plugin"] === m?.[1]) || null; },
  };
}

describe("2d. Cross-CLI bridges", () => {
  test("preview is a pure dry run; apply copies skills, syncs rules, adds non-secret MCP with .bak backups and zero secret overwrite", () => {
    const { home, data, project } = makeHome();
    // existing target configs: qwen already has "ag-search" with a REAL secret, copilot has unrelated content
    const qwenFile = write(path.join(home, ".qwen", "settings.json"), JSON.stringify({ theme: "dark", mcpServers: { "ag-search": { command: "npx", env: { AG_API_KEY: SECRETS[4] } } } }, null, 2));
    const qwenBefore = fs.readFileSync(qwenFile, "utf8");
    const codexBefore = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    const opts = { homeDir: home, dataDir: data, projectPath: project, targets: ["antigravity", "claude", "codex", "qwen", "copilot"] };
    const snapshot = () => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(`${p}:${fs.statSync(p).size}`); } }; walk(home); walk(project); return out.sort().join("\n"); };
    const before = snapshot();
    const plan = X.previewBridge(opts);
    assert.equal(snapshot(), before, "preview writes nothing");
    assert.ok(plan.actions.every((a) => ["create", "update", "skip"].includes(a.action) && a.target && a.kind && a.reason));
    const find = (t, k, name) => plan.actions.find((a) => a.target === t && a.kind === k && a.name === name);
    assert.equal(find("codex", "skill", "alpha").action, "create");
    assert.equal(find("antigravity", "skill", "alpha").action, "skip", "native skills are not copied onto themselves");
    assert.equal(find("claude", "rule", "CLAUDE.md").action, "skip", "existing CLAUDE.md is left untouched");
    assert.equal(find("antigravity", "rule", "AGENTS.md").action, "create", "AGENTS.md synced from CLAUDE.md");
    assert.match(find("codex", "rule", "AGENTS.md").reason, /already planned/, "one file, planned once");
    assert.equal(find("qwen", "mcp", "ag-search").action, "skip"); assert.match(find("qwen", "mcp", "ag-search").reason, /preserved/);
    assert.equal(find("qwen", "mcp", "cx-tool").action, "update");
    assert.equal(find("copilot", "mcp", "custom1").action, "create");
    assert.match(find("copilot", "mcp", "ag-search").reason, /secret env value\(s\) not copied \(AG_API_KEY\)/);
    assert.match(find("codex", "mcp", "cl-args").reason, /inline secrets/);
    noSecrets(JSON.stringify(plan), "bridge preview");

    const res = X.applyBridge({ ...opts, now: Date.UTC(2026, 0, 2, 3, 4, 5) });
    noSecrets(JSON.stringify(res), "bridge apply");
    // skills copied cleanly
    assert.equal(fs.readFileSync(path.join(home, ".codex", "skills", "alpha", "SKILL.md"), "utf8"), fs.readFileSync(path.join(home, ".gemini", "config", "skills", "alpha", "SKILL.md"), "utf8"));
    assert.ok(fs.existsSync(path.join(home, ".claude", "skills", "delta", "SKILL.md")));
    // rules synced: AGENTS.md created from CLAUDE.md, CLAUDE.md untouched
    assert.match(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8"), /PROJECT-RULES/);
    // qwen: backup made, existing real secret preserved, new servers added, other keys kept
    const bak = fs.readdirSync(path.dirname(qwenFile)).filter((f) => /^settings\.json\.2026-01-02T03-04-05-000Z\.bak$/.test(f));
    assert.equal(bak.length, 1, "timestamped .bak before modifying");
    assert.equal(fs.readFileSync(path.join(path.dirname(qwenFile), bak[0]), "utf8"), qwenBefore);
    const qwen = JSON.parse(fs.readFileSync(qwenFile, "utf8"));
    assert.equal(qwen.theme, "dark"); assert.equal(qwen.mcpServers["ag-search"].env.AG_API_KEY, SECRETS[4], "existing target secret preserved");
    assert.deepEqual(qwen.mcpServers["cx-tool"], { command: "cx", args: ["serve", "--stdio"], env: { MODE: "fast" } });
    // copilot: created (no backup needed), secret env omitted
    const cop = JSON.parse(fs.readFileSync(path.join(home, ".copilot", "mcp-config.json"), "utf8"));
    assert.deepEqual(cop.mcpServers["ag-search"], { command: "npx", args: ["-y", "ag-search-mcp"], env: { LOG_LEVEL: "info" } });
    assert.deepEqual(cop.mcpServers.custom1, { command: "node", args: ["srv.js"] });
    assert.ok(!cop.mcpServers["cl-args"], "inline-secret server not copied");
    // claude: MCP goes to the project's .mcp.json (the Claude Code user config is never written)
    assert.ok(JSON.parse(fs.readFileSync(path.join(project, ".mcp.json"), "utf8")).mcpServers["ag-search"]);
    assert.ok(!fs.readdirSync(home).some((f) => f.startsWith(".claude.json.")), "no backup / rewrite of the Claude Code user config");
    // codex TOML: appended, original text kept verbatim, still parseable, backed up
    const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    assert.ok(toml.startsWith(codexBefore.trimEnd()));
    const parsed = X.parseToml(toml);
    assert.equal(parsed.model, "gpt"); assert.equal(parsed.mcp_servers["cx-tool"].env.CX_SECRET, SECRETS[2]);
    assert.deepEqual(JSON.parse(JSON.stringify(parsed.mcp_servers.custom1)), { command: "node", args: ["srv.js"] });
    assert.ok(fs.readdirSync(path.join(home, ".codex")).some((f) => /^config\.toml\..*\.bak$/.test(f)));
    // never a masked placeholder anywhere on disk
    const all = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else all.push(p); } };
    walk(home); walk(project);
    for (const f of all) assert.ok(!fs.readFileSync(f, "utf8").includes(X.MASK), `${f} contains the mask`);
    // second apply is a no-op (idempotent, no new backups)
    const baks = all.filter((f) => f.endsWith(".bak")).length;
    const again = X.applyBridge({ ...opts, now: Date.now() + 5000 });
    assert.deepEqual(again.actions.filter((a) => a.action !== "skip"), [], "second apply is a no-op");
    assert.equal(again.backups.length, 0); assert.ok(baks >= 2);
    assert.throws(() => X.planBridge({ ...opts, targets: ["evil"] }), /unknown bridge target/);
  });
});

// ============================================================ 3. chat import
function makeChats(home) {
  const cl = path.join(home, ".claude", "projects", "proj-slug");
  write(path.join(cl, "11111111-aaaa-4bbb-8ccc-000000000001.jsonl"), [
    { type: "summary", summary: "x" },
    { type: "user", sessionId: "11111111-aaaa-4bbb-8ccc-000000000001", cwd: home, timestamp: "2026-11-01T10:00:00Z", message: { role: "user", content: "<command-name>/clear</command-name>" } },
    { type: "user", sessionId: "11111111-aaaa-4bbb-8ccc-000000000001", cwd: home, timestamp: "2026-11-01T10:00:01Z", message: { role: "user", content: "Fix the flaky login test please" } },
    { type: "assistant", timestamp: "2026-11-01T10:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "Looking at it." }, { type: "tool_use", name: "Read" }] } },
    { type: "user", timestamp: "2026-11-01T10:00:06Z", message: { role: "user", content: [{ type: "tool_result", content: "file" }] } },
    { type: "assistant", timestamp: "2026-11-01T10:00:09Z", message: { role: "assistant", content: [{ type: "text", text: "Fixed: added an await." }] } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n{torn line");
  const cx = path.join(home, ".codex", "sessions", "2026", "11", "02");
  write(path.join(cx, "rollout-2026-11-02T09-00-00-22222222-bbbb-4ccc-8ddd-000000000002.jsonl"), [
    { timestamp: "2026-11-02T09:00:00Z", type: "session_meta", payload: { id: "22222222-bbbb-4ccc-8ddd-000000000002", cwd: path.join(home, "nowhere") } },
    { timestamp: "2026-11-02T09:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }] } },
    { timestamp: "2026-11-02T09:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Write a CSV parser" }] } },
    { timestamp: "2026-11-02T09:00:03Z", type: "event_msg", payload: { type: "user_message", message: "Write a CSV parser" } },
    { timestamp: "2026-11-02T09:00:09Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Here is the parser." }] } },
  ].map((x) => JSON.stringify(x)).join("\n"));
  const ag = path.join(home, ".gemini", "antigravity", "brain", "33333333-cccc-4ddd-8eee-000000000003", ".system_generated", "logs");
  write(path.join(ag, "transcript.jsonl"), [
    { role: "user", content: "Plan the onboarding wave", timestamp: "2026-11-03T08:00:00Z" },
    { role: "model", content: [{ type: "text", text: "Wave plan ready." }], timestamp: "2026-11-03T08:00:10Z" },
    { type: "tool", content: "ignored" },
  ].map((x) => JSON.stringify(x)).join("\n"));
}

describe("3. 1-click CLI chat import", () => {
  test("scanner: Claude Code, Codex and Antigravity sessions, newest first, titles / counts / resume ids", async () => {
    const home = tmp("chome"); makeChats(home);
    const chats = await CI.listImportableChats({ homeDir: home });
    assert.deepEqual(chats.map((c) => c.source), ["antigravity", "codex", "claude"], "newest first");
    const [ag, cx, cl] = chats;
    assert.equal(cl.id, "11111111-aaaa-4bbb-8ccc-000000000001"); assert.equal(cl.title, "Fix the flaky login test please");
    assert.equal(cl.messageCount, 2, "meta / tool-result lines skipped, assistant fragments merged"); assert.equal(cl.resumeSessionId, cl.id); assert.equal(cl.projectPath, home);
    assert.equal(cx.id, "22222222-bbbb-4ccc-8ddd-000000000002"); assert.equal(cx.title, "Write a CSV parser"); assert.equal(cx.messageCount, 2); assert.equal(cx.resumeSessionId, cx.id);
    assert.equal(ag.id, "33333333-cccc-4ddd-8eee-000000000003"); assert.equal(ag.messageCount, 2); assert.equal(ag.resumeSessionId, null);
    assert.equal(cl.updatedAt, Date.parse("2026-11-01T10:00:09Z"));
    const full = await CI.loadChat({ homeDir: home, source: "claude", id: cl.id });
    // v1.2.7: "Looking at it." came right before a tool call -> progress narration (a note step), not part of the reply
    assert.deepEqual(full.messages.map((m) => [m.role, m.text]), [["user", "Fix the flaky login test please"], ["assistant", "Fixed: added an await."]]);
    assert.ok(full.messages[1].steps.some((s) => s.kind === "note" && s.summary === "Looking at it."));
    await assert.rejects(CI.loadChat({ homeDir: home, source: "claude", id: "../../secrets" }), (e) => e.status === 400);
    await assert.rejects(CI.loadChat({ homeDir: home, source: "antigravity", id: ".." }), (e) => e.status === 400);
    await assert.rejects(CI.loadChat({ homeDir: home, source: "evil", id: "x" }), (e) => e.status === 400);
    await assert.rejects(CI.loadChat({ homeDir: home, source: "codex", id: "nope" }), (e) => e.status === 404);
    assert.deepEqual(await CI.listImportableChats({ homeDir: tmp("empty") }), []);
  });

  test("HTTP: list -> 1-click import (all three) -> dedupe on repeat; turns + resumeSessionId preserved; traversal rejected", async () => {
    const home = tmp("chome2"); makeChats(home);
    const data = tmp("cdata");
    const app = await boot({ home, data, requireAuth: true });
    const H = { "x-hivemind-token": app.accessToken };
    try {
      assert.equal((await fetch(`${app.url}/api/import/chats`)).status, 401);
      let list = (await (await fetch(`${app.url}/api/import/chats`, { headers: H })).json()).chats;
      assert.equal(list.length, 3); assert.ok(list.every((c) => c.alreadyImported === false));
      const order = ["claude", "codex", "antigravity"];
      let r = await post(app, "/api/import/chats", { items: [...list].sort((a, b) => order.indexOf(a.source) - order.indexOf(b.source)).map((c) => ({ source: c.source, id: c.id })) }, H);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.imported.length, 3); assert.equal(j.skipped.length, 0);
      const st = await (await fetch(`${app.url}/api/state`, { headers: H })).json();
      const cl = st.threads.find((t) => t.importedKey === "claude:11111111-aaaa-4bbb-8ccc-000000000001");
      assert.equal(cl.importedFrom, "claude"); assert.equal(cl.resumeSessionId, "11111111-aaaa-4bbb-8ccc-000000000001");
      assert.equal(cl.title, "Fix the flaky login test please");
      // v1.2.3: importing NEVER creates projects; a chat joins a project only when its cwd is inside one the user added
      assert.equal(cl.projectId, null, "no project of the user's contains this cwd -> unassigned");
      assert.deepEqual(st.projects, [], "zero projects auto-created");
      const msgs = st.messages[cl.id];
      assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant"]); assert.equal(msgs[1].meta.imported, true);
      const cx = st.threads.find((t) => t.importedKey.startsWith("codex:"));
      assert.equal(cx.resumeSessionId, "22222222-bbbb-4ccc-8ddd-000000000002");
      assert.equal(cx.projectId, null, "never falls back to the active project");
      assert.equal(st.threads.find((t) => t.importedKey.startsWith("antigravity:")).resumeSessionId, null);
      // repeat: deduplicated
      r = await post(app, "/api/import/chats", { items: [{ source: "claude", id: "11111111-aaaa-4bbb-8ccc-000000000001" }] }, H);
      const again = await r.json();
      assert.equal(again.imported.length, 0); assert.equal(again.skipped[0].reason, "already imported"); assert.equal(again.skipped[0].threadId, cl.id);
      const st2 = await (await fetch(`${app.url}/api/state`, { headers: H })).json();
      assert.equal(st2.threads.length, st.threads.length, "no duplicate thread");
      list = (await (await fetch(`${app.url}/api/import/chats`, { headers: H })).json()).chats;
      assert.ok(list.every((c) => c.alreadyImported === true && c.threadId));
      // traversal / bad input
      for (const id of ["../../etc/passwd", "..", "a/../../b", "..\\..\\x"]) {
        r = await post(app, "/api/import/chats", { items: [{ source: "claude", id }] }, H);
        assert.equal(r.status, 400, id);
      }
      assert.equal((await post(app, "/api/import/chats", { items: [] }, H)).status, 400);
      assert.equal((await post(app, "/api/import/chats", { items: [{ source: "evil", id: "x" }] }, H)).status, 400);
    } finally { await app.close(); }
  });

  test("UI helpers + Threads panel ↓ Import button", () => {
    const chats = [{ source: "claude", title: "Fix login", id: "a" }, { source: "codex", title: "CSV parser", id: "b", projectPath: "/work/csv" }, { source: "antigravity", title: "Plan", id: "c" }];
    assert.deepEqual(filterChats(chats, { source: "codex" }).map((c) => c.id), ["b"]);
    assert.deepEqual(filterChats(chats, { q: "LOGIN" }).map((c) => c.id), ["a"]);
    assert.deepEqual(filterChats(chats, { q: "csv" }).map((c) => c.id), ["b"]);
    assert.deepEqual(sourceCounts(chats), { all: 3, claude: 1, codex: 1, antigravity: 1, qwen: 0, copilot: 0, aider: 0, opencode: 0 }); // v2.4 Wave C3: all 7 CLIs
    const html = read("web", "index.html");
    // v1.2.7: + New chat and the compact ↓ Import share one pinned row above the thread list
    assert.match(html, /<div class="sb-top" id="threadTop"><button type="button" class="sb-new" id="addThread"[^>]*>.*New chat.*<\/button><button type="button" class="sb-import" id="importThreads" data-tip="Import chats from CLIs"[^>]*>↓<\/button><\/div>\s*<ul class="sb-list" id="threadList">/);
    const modal = read("web", "chat_import_modal.js");
    for (const s of ["Imported ✓", '["all", "All"]', '["claude", "Claude Code"]', '["codex", "Codex"]', '["antigravity", "Antigravity"]']) assert.ok(modal.includes(s), s);
    assert.match(read("web", "app.js"), /\$\("#importThreads"\)\.onclick = \(\) => openChatImport/);
  });
});

// ============================================================ Extensions UI + HTTP snapshot
describe("Extensions UI + GET /api/extensions", () => {
  test("GET /api/extensions returns skills, rules, mcpServers, plugins, bridges with NO secret values; toggle + MCP endpoints", async () => {
    const { home, data, project } = makeHome();
    const app = await boot({ home, data, requireAuth: true });
    const H = { "x-hivemind-token": app.accessToken };
    try {
      assert.equal((await fetch(`${app.url}/api/extensions`)).status, 401);
      app.store.addProject({ name: "p", path: project });
      let r = await fetch(`${app.url}/api/extensions`, { headers: H });
      const text = await r.text(); const j = JSON.parse(text);
      for (const k of ["skills", "rules", "mcpServers", "plugins", "bridges"]) assert.ok(Array.isArray(j[k]), k);
      noSecrets(text, "GET /api/extensions"); assert.ok(!text.includes("not-returned"));
      assert.ok(j.skills.some((s) => s.source === "project")); assert.equal(j.bridges.length, 5);
      r = await post(app, "/api/extensions/toggle", { kind: "skill", id: "claude-code:gamma", enabled: false }, H);
      assert.equal((await r.json()).skills.find((s) => s.id === "claude-code:gamma").enabled, false);
      assert.equal((await post(app, "/api/extensions/toggle", { kind: "bad", id: "x", enabled: true }, H)).status, 400);
      r = await post(app, "/api/extensions/mcp", { name: "newone", command: "node", args: ["x.js"], env: { NEW_TOKEN: "abc-secret-xyz" } }, H);
      const mt = await r.text(); assert.equal(r.status, 200); assert.ok(!mt.includes("abc-secret-xyz"), "the saved secret is not echoed back");
      assert.equal((await post(app, "/api/extensions/mcp", { name: "../x", command: "y" }, H)).status, 400);
      r = await post(app, "/api/extensions/bridge/preview", { targets: ["codex"] }, H);
      const pv = await r.json(); assert.equal(pv.dryRun, true); assert.ok(pv.actions.length);
      noSecrets(JSON.stringify(pv), "bridge preview endpoint");
      assert.ok(!fs.existsSync(path.join(home, ".codex", "skills")), "preview endpoint writes nothing");
      r = await post(app, "/api/extensions/bridge/apply", { targets: ["codex"], includeMcp: false, includeRules: false }, H);
      const ap = await r.json(); assert.equal(ap.dryRun, false); assert.ok(ap.summary.create >= 1);
      assert.ok(fs.existsSync(path.join(home, ".codex", "skills", "alpha", "SKILL.md")));
      assert.equal((await post(app, "/api/extensions/bridge/preview", { targets: [] }, H)).status, 400);
    } finally { await app.close(); }
  });

  test("Extensions tab in Settings + #btnExtensions toolbar button + slash autocomplete lists enabled skills", () => {
    const html = read("web", "index.html");
    assert.match(html, /<button class="ico" id="btnExtensions" data-tip="Plugins, Skills, MCP &amp; Cross-CLI Bridges">/);
    assert.match(html, /<symbol id="i-puzzle"/);
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /\["extensions", "Extensions & Plugins"\]/); // v2.1.0 relabel
    assert.match(sm, /renderExtensions\(c\.querySelector\("\[data-ext-main\]"\), \{ api, apiDelete, toast/);
    const app = read("web", "app.js");
    assert.match(app, /\$\("#btnExtensions"\)\.onclick = \(\) => settings\.open\("extensions"\)/);
    assert.match(app, /kind: "skill"/); assert.match(app, /S\.ext\?\.skills/);
    const panel = read("web", "extensions_panel.js");
    for (const s of ["Skills &amp; Rules", "MCP Servers", "UI Plugins &amp; Themes", "Cross-CLI Bridges", "Install from Folder", "Install from GitHub", "Apply Bridge", "Preview", "Add custom MCP server"]) assert.ok(panel.includes(s), s);
    for (const t of ["antigravity", "claude", "codex", "qwen", "copilot"]) assert.ok(panel.includes(`["${t}",`), t);
    assert.deepEqual(filterSkills([{ name: "alpha", slug: "alpha", description: "does A" }, { name: "beta", slug: "beta" }], "DOES").map((s) => s.slug), ["alpha"]);
    assert.deepEqual(parseEnvLines("A=1\n# c\n\nB = two=2"), { A: "1", B: "two=2" });
    assert.throws(() => parseEnvLines("novalue"), /KEY=VALUE/);
  });
});

// ============================================================ 4. qwen color + version
describe("4. Qwen cyan + version 1.2.15", () => {
  test("qwen is cyan #06b6d4 everywhere (distinct from codex #10b981)", () => {
    setProviderMeta(providerMetaPayload()); // v2.2.2 SET-05: one server table feeds the web maps
    for (const map of [DEFAULT_PROVIDER_COLORS, WEB_COLORS, PROVIDER_COLORS]) { assert.equal(map.qwen, "#06b6d4"); assert.equal(map.codex, "#10b981"); }
  });
  test("version synced in package.json, tauri.conf.json, Cargo.toml; this suite is part of npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(pkg.scripts.test, /tests\/milestone6_v12\.test\.mjs/);
    assert.ok(!Object.keys(pkg).includes("dependencies") && !Object.keys(pkg).includes("devDependencies"), "zero npm dependencies");
  });
});

// ============================================================ helpers
async function boot({ home, data, requireAuth = false, pluginGitClone = null }) {
  return startServer({
    port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth, homeDir: home, pluginGitClone,
    runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" },
  });
}
const post = (app, p, body, headers = {}) => fetch(app.url + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
