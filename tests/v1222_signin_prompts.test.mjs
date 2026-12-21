// v1.2.22 Proactive Sign-In Prompts for any installed CLI waiting on login.
//  - pure: hasCliSignIn (env / file presence / telemetry only - never content), looksLikeAuthError, buildProviders flags;
//  - pure: splitModelGroups (needsSignIn group), capability pickers, pickForTask, slash availability skip needsSignIn;
//  - server: settings.mutedSignInClis, POST /api/setup/recheck, runtime auth failures, terminal exit re-check;
//  - real headless Chrome: "Sign in needed" bar (even after the installer bar was dismissed), mute, footer button opens
//    the Terminal, and once signed in the bar hides and the card appears under "Budget, BYOK & Local".
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasCliSignIn, looksLikeAuthError, buildProviders, discoverAll, SIGNIN_CLIS, BYOK_ENV_VARS } from "../server/discovery.mjs";
import { splitModelGroups } from "../web/model_drag.js";
import { capabilityOptions, resolveCapabilityRoute } from "../server/capabilities.mjs";
import { pickForTask, buildRouterState, slashTargetAvailable } from "../server/router.mjs";
import { normalizeMutedSignInClis } from "../server/state_store.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { TerminalManager } from "../server/terminal.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOME = path.join(os.tmpdir(), "hmd-signin-fake-home"); // never touched on disk: `exists` is injected
const NONE = () => false;
const only = (...files) => (f) => files.map((x) => path.normalize(x)).includes(path.normalize(f));
const WIN_ENV = { APPDATA: path.join(HOME, "AppData", "Roaming"), LOCALAPPDATA: path.join(HOME, "AppData", "Local") };
// sign-in env tokens for every login CLI that are NOT BYOK keys (so BYOK flags stay untouched)
const SIGNED = Object.freeze({ CLAUDE_CODE_OAUTH_TOKEN: "x", CODEX_API_KEY: "x", DASHSCOPE_API_KEY: "x", GH_TOKEN: "x" });

// ------------------------------------------------------------------ hasCliSignIn
describe("v1.2.22 unit: hasCliSignIn", () => {
  test("SIGNIN_CLIS is the frozen list of login CLIs", () => {
    assert.deepEqual([...SIGNIN_CLIS], ["agy", "claude", "codex", "qwen", "copilot"]);
    assert.ok(Object.isFrozen(SIGNIN_CLIS));
    for (const k of Object.keys(SIGNED)) assert.ok(!BYOK_ENV_VARS.includes(k), `${k} is not a BYOK key`);
  });
  test("nothing anywhere -> false for qwen / copilot / claude / codex (linux + win32); agy defaults to true", () => {
    for (const platform of ["linux", "win32"]) {
      for (const cli of ["qwen", "copilot", "claude", "codex"]) assert.equal(hasCliSignIn(cli, { env: {}, home: HOME, platform, exists: NONE }), false, `${cli} ${platform}`);
      assert.equal(hasCliSignIn("agy", { env: {}, home: HOME, platform, exists: NONE }), true);
    }
  });
  test("qwen: DASHSCOPE_API_KEY / QWEN_API_KEY / OPENAI_API_KEY (non-empty), ~/.qwen/{oauth_creds,credentials}.json, or a settings.json that selects an auth type (v2.3)", () => {
    for (const k of ["DASHSCOPE_API_KEY", "QWEN_API_KEY", "OPENAI_API_KEY"]) {
      assert.equal(hasCliSignIn("qwen", { env: { [k]: "x" }, home: HOME, exists: NONE }), true, k);
      assert.equal(hasCliSignIn("qwen", { env: { [k]: "  " }, home: HOME, exists: NONE }), false, `${k} blank`);
    }
    for (const f of ["oauth_creds.json", "credentials.json"]) assert.equal(hasCliSignIn("qwen", { env: {}, home: HOME, exists: only(path.join(HOME, ".qwen", f)) }), true, f);
    const settings = path.join(HOME, ".qwen", "settings.json");
    assert.equal(hasCliSignIn("qwen", { env: {}, home: HOME, exists: only(settings), readSettings: () => "{\"theme\":\"dark\"}" }), false, "v2.3: a bare settings.json is NOT a sign-in");
    assert.equal(hasCliSignIn("qwen", { env: {}, home: HOME, exists: only(settings), readSettings: () => "{\"selectedAuthType\":\"qwen-oauth\"}" }), true, "settings.json with an auth type");
    assert.equal(hasCliSignIn("qwen", { env: { GH_TOKEN: "x" }, home: HOME, exists: only(path.join(HOME, ".codex", "auth.json")) }), false, "other CLIs' signals do not count");
  });
  test("copilot: COPILOT_GITHUB_TOKEN / GH_TOKEN / GITHUB_TOKEN or its config / gh hosts files", () => {
    for (const k of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) assert.equal(hasCliSignIn("copilot", { env: { [k]: "x" }, home: HOME, exists: NONE }), true, k);
    for (const f of [path.join(HOME, ".copilot", "config.json"), path.join(HOME, ".config", "github-copilot", "hosts.json"), path.join(HOME, ".config", "github-copilot", "apps.json"), path.join(HOME, ".config", "gh", "hosts.yml")]) {
      assert.equal(hasCliSignIn("copilot", { env: {}, home: HOME, platform: "linux", exists: only(f) }), true, f);
    }
  });
  test("copilot on Windows: APPDATA 'GitHub CLI/hosts.yml', APPDATA 'GitHub Copilot/hosts.json', LOCALAPPDATA 'github-copilot/hosts.json'", () => {
    const files = [path.join(WIN_ENV.APPDATA, "GitHub CLI", "hosts.yml"), path.join(WIN_ENV.APPDATA, "GitHub Copilot", "hosts.json"), path.join(WIN_ENV.LOCALAPPDATA, "github-copilot", "hosts.json")];
    for (const f of files) {
      assert.equal(hasCliSignIn("copilot", { env: WIN_ENV, home: HOME, platform: "win32", exists: only(f) }), true, f);
      assert.equal(hasCliSignIn("copilot", { env: WIN_ENV, home: HOME, platform: "linux", exists: only(f) }), false, `${f} only counts on Windows`);
    }
    assert.equal(hasCliSignIn("copilot", { env: {}, home: HOME, platform: "win32", exists: NONE }), false, "no APPDATA set -> no Windows paths probed");
  });
  test("claude: ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN, a live usage reading, macOS Keychain default, or ~/.claude credentials file", () => {
    for (const k of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) assert.equal(hasCliSignIn("claude", { env: { [k]: "x" }, home: HOME, platform: "linux", exists: NONE }), true, k);
    assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform: "win32", exists: NONE, telemetry: { claude: { fiveHPct: 0 } } }), true, "5h reading of 0 % still counts");
    assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform: "win32", exists: NONE, telemetry: { claude: { weeklyPct: 40 } } }), true);
    assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform: "win32", exists: NONE, telemetry: { claude: { weeklyPct: null, fiveHPct: null } } }), false, "null readings do not count");
    assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform: "darwin", exists: NONE }), true, "macOS Keychain");
    for (const f of [".credentials.json", "credentials.json"]) for (const platform of ["win32", "linux"]) {
      assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform, exists: only(path.join(HOME, ".claude", f)) }), true, `${f} ${platform}`);
    }
    assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform: "win32", exists: only(path.join(HOME, ".claude.json")) }), false, "the account file is not a sign-in signal (and never probed)");
  });
  test("codex: OPENAI_API_KEY / CODEX_API_KEY, a live usage reading, or ~/.codex/auth.json", () => {
    for (const k of ["OPENAI_API_KEY", "CODEX_API_KEY"]) assert.equal(hasCliSignIn("codex", { env: { [k]: "x" }, home: HOME, exists: NONE }), true, k);
    assert.equal(hasCliSignIn("codex", { env: {}, home: HOME, exists: NONE, telemetry: { codex: { weeklyPct: 12 } } }), true);
    assert.equal(hasCliSignIn("codex", { env: {}, home: HOME, exists: NONE, telemetry: { codex: { fiveHPct: 3 } } }), true);
    assert.equal(hasCliSignIn("codex", { env: {}, home: HOME, exists: only(path.join(HOME, ".codex", "auth.json")) }), true);
    assert.equal(hasCliSignIn("codex", { env: {}, home: HOME, exists: NONE, telemetry: { claude: { weeklyPct: 12 } } }), false, "another CLI's usage does not count");
  });
  test("agy: false only when the telemetry check explicitly failed (ok === false)", () => {
    assert.equal(hasCliSignIn("agy", { telemetry: null, exists: NONE }), true);
    assert.equal(hasCliSignIn("agy", { telemetry: { agy: null }, exists: NONE }), true);
    assert.equal(hasCliSignIn("agy", { telemetry: { agy: { ok: true } }, exists: NONE }), true);
    assert.equal(hasCliSignIn("agy", { telemetry: { agy: { ok: false, error: "no usage groups (agy not signed in?)" } }, exists: NONE }), false);
  });
  test("any other CLI -> true", () => {
    for (const cli of ["aider", "opencode", "something-else"]) assert.equal(hasCliSignIn(cli, { env: {}, home: HOME, exists: NONE }), true, cli);
  });
  test("privacy: presence-only - never reads / parses / logs content; a throwing probe means 'absent'; always a boolean", () => {
    const seen = [];
    const r = hasCliSignIn("copilot", { env: WIN_ENV, home: HOME, platform: "win32", exists: (f) => { seen.push(f); return false; } });
    assert.equal(r, false); assert.equal(typeof r, "boolean");
    assert.equal(seen.length, 7, "4 home paths + 3 Windows paths, existence checks only");
    assert.equal(hasCliSignIn("claude", { env: {}, home: HOME, platform: "win32", exists: () => { throw new Error("EACCES"); } }), false);
    assert.equal(hasCliSignIn("qwen", { env: {}, home: HOME, exists: () => "truthy-but-not-true" }), false, "only a strict true from exists() counts");
    for (const cli of SIGNIN_CLIS) assert.equal(typeof hasCliSignIn(cli, { env: { ...SIGNED, OPENAI_API_KEY: "sk-secret" }, home: HOME, exists: NONE }), "boolean", cli);
    const src = read("server", "discovery.mjs");
    const fn = src.slice(src.indexOf("export const SIGNIN_CLIS"), src.indexOf("export function buildProviders"));
    assert.ok(fn.includes("export function hasCliSignIn") && fn.includes("export function looksLikeAuthError"));
    assert.doesNotMatch(fn, /readFile|readFileSync|createReadStream|openSync|JSON\.parse|console\.|readdir/, "never reads, parses or logs");
  });
});

// ------------------------------------------------------------------ looksLikeAuthError
describe("v1.2.22 unit: looksLikeAuthError", () => {
  test("real CLI sign-in errors match", () => {
    for (const s of ["Error: Not logged in", "You are not authenticated.", "Please log in to continue", "Please sign in first", "Please run `codex login` to sign in",
      "Run 'qwen auth login' first", "Authentication required", "HTTP 401 Unauthorized", "401: unauthorized", "Your token expired", "token has expired", "OAuth authentication required",
      "login required", "Session invalid, please re-authenticate", "You need to reauthenticate"]) assert.equal(looksLikeAuthError(s), true, s);
  });
  test("ordinary failures and empty input do not match", () => {
    for (const s of ["", null, undefined, "ENOENT: no such file", "rate limit reached, retry in 5 min", "TypeError: x is not a function", "build failed: 3 errors", "500 Internal Server Error", "the login page now renders"]) {
      assert.equal(looksLikeAuthError(s), false, String(s));
    }
  });
});

// ------------------------------------------------------------------ buildProviders / discoverAll
const CLIS = (ids) => Object.fromEntries(ids.map((c) => [c, { cli: c, found: true, path: `/fake/bin/${c}`, status: "ok" }]));
const LOGIN_FOUND = ["claude", "codex", "agy", "qwen", "copilot"];

describe("v1.2.22 unit: buildProviders sign-in flags", () => {
  test("installed but not signed in -> needsSignIn:true, signedIn:false, available:false (installed + binPath kept)", () => {
    const p = buildProviders({ clis: CLIS(LOGIN_FOUND), env: {}, home: HOME, platform: "linux", exists: NONE, telemetry: { agy: { ok: false } } });
    for (const id of ["claude", "fable", "codex", "qwen", "copilot", "gclaude", "gemini"]) {
      assert.equal(p[id].needsSignIn, true, id); assert.equal(p[id].signedIn, false, id); assert.equal(p[id].available, false, id);
      assert.equal(p[id].installed, true, id); assert.equal(p[id].binPath, `/fake/bin/${p[id].cli}`, id); assert.equal(p[id].discovery, "needs_sign_in", id);
    }
  });
  test("signed in -> needsSignIn:false, signedIn:true, available:true", () => {
    const p = buildProviders({ clis: CLIS(LOGIN_FOUND), env: { ...SIGNED }, home: HOME, platform: "linux", exists: NONE });
    for (const id of ["claude", "fable", "codex", "qwen", "copilot", "gclaude", "gemini"]) {
      assert.equal(p[id].needsSignIn, false, id); assert.equal(p[id].signedIn, true, id); assert.equal(p[id].available, true, id);
    }
  });
  test("a runtime auth failure (Set or array) overrides a positive detection for that CLI only", () => {
    for (const failed of [new Set(["qwen"]), ["qwen"]]) {
      const p = buildProviders({ clis: CLIS(LOGIN_FOUND), env: { ...SIGNED }, home: HOME, platform: "linux", exists: NONE, authFailedClis: failed });
      assert.equal(p.qwen.needsSignIn, true); assert.equal(p.qwen.available, false);
      assert.equal(p.codex.needsSignIn, false); assert.equal(p.codex.available, true);
    }
  });
  test("not-installed login CLIs, BYOK seats and local servers are never 'needs sign-in'", () => {
    const local = { ollama: { reachable: true, kind: "ollama", models: ["m:7b"] }, "my-box": { reachable: true, kind: "openai", baseUrl: "http://127.0.0.1:9", models: [] } };
    const p = buildProviders({ clis: CLIS(["aider"]), local, env: { OPENAI_API_KEY: "x" }, home: HOME, exists: NONE });
    for (const id of ["claude", "codex", "qwen", "copilot", "gclaude", "aider", "opencode", "ollama", "lmstudio", "local:my-box"]) {
      assert.equal(p[id].needsSignIn, false, id); assert.equal(p[id].signedIn, true, id);
    }
    assert.equal(p.aider.available, true); assert.equal(p.claude.available, false); assert.equal(p.claude.installed, false);
  });
  test("telemetry fallback: a Claude / Codex usage reading signs them in; agy ok:false does not", () => {
    const p = buildProviders({ clis: CLIS(["claude", "codex", "agy"]), env: {}, home: HOME, platform: "win32", exists: NONE, telemetry: { claude: { weeklyPct: 10 }, codex: { fiveHPct: 2 }, agy: { ok: false } } });
    assert.equal(p.claude.needsSignIn, false); assert.equal(p.fable.needsSignIn, false); assert.equal(p.codex.needsSignIn, false);
    assert.equal(p.gclaude.needsSignIn, true); assert.equal(p.gemini.needsSignIn, true);
  });
  test("discoverAll threads telemetry + authFailedClis through to buildProviders", async () => {
    const d = await discoverAll({ skipPath: true, skipLocal: true, env: {}, home: HOME, platform: "linux", exists: NONE, overrides: {}, telemetry: { agy: { ok: false } }, authFailedClis: ["qwen"] });
    for (const p of Object.values(d.providers)) { assert.equal(typeof p.needsSignIn, "boolean"); assert.equal(typeof p.signedIn, "boolean"); }
    assert.match(read("server", "discovery.mjs"), /const providers = buildProviders\(\{ clis, local, localModel, env, platform, home, hasStoredKey: hasStoredKey === true, exists, telemetry, authFailedClis \}\);/);
    assert.match(read("server", "discovery.mjs"), /const signedIn = |signedIn = signedInFor\(cat\.cli\);/);
    assert.match(read("server", "discovery.mjs"), /!failedSet\.has\(cli\) && hasCliSignIn\(cli, \{ env, home, platform, telemetry, exists \}\)/);
  });
});

// ------------------------------------------------------------------ UI grouping + routing
const P = (id, tier, extra = {}) => ({ id, tier, available: true, ...extra });
const WAIT = { available: false, needsSignIn: true, signedIn: false, installed: true };

describe("v1.2.22 unit: splitModelGroups", () => {
  test("needsSignIn providers are hidden from both sections and listed in needsSignIn", () => {
    const list = [P("claude", "flagship", { cli: "claude" }), P("qwen", "budget", { cli: "qwen", ...WAIT }), P("copilot", "mid", { cli: "copilot", ...WAIT, usage: { weeklyPct: 5 } }),
      P("aider", "mid", { available: false, needsApiKey: true }), P("lmstudio", "local", { available: false }), P("ollama", "local")];
    const g = splitModelGroups(list);
    assert.deepEqual(g.quota.map((p) => p.id), ["claude"]);
    assert.deepEqual(g.unmetered.map((p) => p.id), ["ollama"]);
    assert.deepEqual(g.needsSignIn.map((p) => p.id), ["qwen", "copilot"], "needsSignIn wins even with a usage reading");
    assert.deepEqual(g.needsApiKey.map((p) => p.id), ["aider"]);
    assert.deepEqual(g.notInstalled.map((p) => p.id), ["lmstudio"]);
    assert.equal(g.hidden, 4); assert.equal(g.hidden, g.needsSignIn.length + g.needsApiKey.length + g.notInstalled.length);
  });
  test("backwards compatible shape; once signed in the card is shown again", () => {
    assert.deepEqual(splitModelGroups([]), { quota: [], unmetered: [], hidden: 0, needsSignIn: [], needsApiKey: [], notInstalled: [] });
    const g = splitModelGroups([P("qwen", "budget", { needsSignIn: false, signedIn: true })]);
    assert.deepEqual(g.unmetered.map((p) => p.id), ["qwen"]); assert.equal(g.hidden, 0);
  });
});

// only qwen (+ optionally claude) installed: an unsigned qwen would otherwise be the only pick
const routerState = (qwenSigned, extra = []) => buildRouterState({
  providers: buildProviders({ clis: CLIS(["qwen", ...extra]), env: qwenSigned ? { ...SIGNED } : { CLAUDE_CODE_OAUTH_TOKEN: "x" }, home: HOME, platform: "linux", exists: NONE }),
});

describe("v1.2.22 unit: routers + pickers never pick a CLI waiting on sign-in", () => {
  test("pickForTask: no auto or manual dispatch to an unsigned qwen; dispatches once signed in", () => {
    const off = routerState(false);
    for (const t of ["code", "summarize", "boilerplate", "read_heavy"]) { const r = pickForTask(t, off); assert.equal(r.ok, false, t); assert.notEqual(r.providerId, "qwen", t); }
    assert.equal(pickForTask("code", off, { manual: "qwen" }).ok, false);
    assert.equal(pickForTask("code", { providers: { qwen: { id: "qwen", available: true, needsSignIn: true, capabilities: ["code"] } } }).ok, false, "needsSignIn alone blocks");
    const on = routerState(true);
    assert.equal(pickForTask("code", on).providerId, "qwen");
    assert.equal(pickForTask("code", on, { manual: "qwen" }).ok, true);
  });
  test("capability pickers / resolveCapabilityRoute skip a CLI waiting on sign-in (defence in depth: available:true + needsSignIn)", () => {
    assert.deepEqual(capabilityOptions("code_review", { providers: { claude: { id: "claude", available: true, needsSignIn: true } } }), []);
    const off = routerState(false, ["claude"]).providers; // claude signed in via env, qwen not
    assert.ok(!capabilityOptions("code_review", { providers: off }).some((o) => o.id === "qwen"));
    const r = resolveCapabilityRoute({ text: "review my code please", providers: { ...off, claude: { ...off.claude, needsSignIn: true } }, settings: { capabilityDefaults: { code_review: "claude" } } });
    assert.notEqual(r.providerId, "claude"); assert.doesNotMatch(r.reason || "", /saved default/);
    const on = routerState(true, ["claude"]).providers;
    assert.ok(capabilityOptions("code_review", { providers: on }).some((o) => o.id === "claude"));
  });
  test("slash targets and the Queen-suggestion path respect needsSignIn", () => {
    assert.equal(slashTargetAvailable("qwen", routerState(false).providers), false);
    assert.equal(slashTargetAvailable("qwen", routerState(true).providers), true);
    assert.match(read("server", "orchestrator.mjs"), /p\.needsApiKey !== true && p\.needsSignIn !== true && p\.prio !== "save"/);
    assert.match(read("server", "router.mjs"), /return p && p\.available !== false && p\.enabled !== false && p\.needsApiKey !== true && p\.needsSignIn !== true;/);
    assert.match(read("server", "capabilities.mjs"), /const usable = \(p\) => [^\n]*p\.needsApiKey !== true && p\.needsSignIn !== true;/);
  });
});

// ------------------------------------------------------------------ runtime auth hooks (orchestrator + terminal)
describe("v1.2.22 unit: runtime auth-failure + terminal-exit hooks", () => {
  test("Orchestrator.noteAuthFailure reports only failed, not-stopped CLI runs with a sign-in error", () => {
    const hits = [];
    const o = new Orchestrator({ store: { state: { threads: [], workers: [] } }, getRouterState: async () => ({}), runners: {}, onAuthError: (x) => hits.push(x) });
    const qwen = { id: "qwen", cli: "qwen" };
    assert.equal(o.noteAuthFailure(qwen, { ok: false, error: "", stderr: "Error: not logged in. Run `qwen` to sign in." }), true);
    assert.equal(o.noteAuthFailure(qwen, { ok: false, error: "exit 1", stderr: "ENOENT" }), false);
    assert.equal(o.noteAuthFailure(qwen, { ok: true, text: "please log in" }), false, "a successful run never counts");
    assert.equal(o.noteAuthFailure(qwen, { ok: false, stopped: true, error: "401 Unauthorized" }), false, "user stop never counts");
    assert.equal(o.noteAuthFailure({ id: "ollama" }, { ok: false, error: "401 Unauthorized" }), false, "no CLI -> nothing to sign in");
    assert.deepEqual(hits, [{ cli: "qwen", providerId: "qwen" }]);
    assert.equal(new Orchestrator({ store: {}, getRouterState: async () => ({}), runners: {} }).noteAuthFailure(qwen, { ok: false, error: "not logged in" }), false, "no hook = no-op");
    const src = read("server", "orchestrator.mjs");
    const rp = src.slice(src.indexOf("  async runProvider("), src.indexOf("    } finally {", src.indexOf("  async runProvider(")));
    assert.match(rp, /this\.noteAuthFailure\(provider, res\);/, "every Queen / worker / Direct run passes through runProvider");
  });
  test("TerminalManager onExit fires once per session with its kind", async () => {
    const exits = [];
    const tm = new TerminalManager({ resolveCommand: async () => ({ file: process.execPath, args: ["-e", "process.exit(0)"], label: "fake" }), onExit: (x) => exits.push(x), flushMs: 10 });
    const s = await tm.start({ kind: "qwen" });
    await tm.session.exited;
    assert.equal(exits.length, 1); assert.equal(exits[0].kind, "qwen"); assert.equal(exits[0].id, s.id);
  });
});

// ------------------------------------------------------------------ state store
describe("v1.2.22 unit: settings.mutedSignInClis", () => {
  test("normalizeMutedSignInClis: dedupe, strict throws on bad input, lenient drops it", () => {
    assert.deepEqual(normalizeMutedSignInClis(["qwen", "qwen", "copilot"]), ["qwen", "copilot"]);
    assert.deepEqual(normalizeMutedSignInClis("qwen"), []); assert.deepEqual(normalizeMutedSignInClis(["qwen", "aider", 3]), ["qwen"]);
    assert.throws(() => normalizeMutedSignInClis("qwen", { strict: true }), /array/);
    assert.throws(() => normalizeMutedSignInClis(["aider"], { strict: true }), /unknown CLI/);
    assert.deepEqual(normalizeMutedSignInClis([], { strict: true }), []);
  });
});

// ------------------------------------------------------------------ server API (+ real headless Chrome)
// The demo server's discovery is replaced by real buildProviders: claude / codex signed in via env, qwen toggles.
function signInDemo() {
  const st = { qwenSigned: false, calls: [] };
  st.discover = async (_settings, opts = {}) => {
    st.calls.push({ authFailedClis: [...(opts.authFailedClis || [])], telemetry: opts.telemetry || null });
    const clis = CLIS(["claude", "codex", "agy", "qwen"]);
    const local = { ollama: { reachable: true, kind: "ollama", models: ["qwen-demo:7b"] } };
    const env = st.qwenSigned ? { ...SIGNED } : { CLAUDE_CODE_OAUTH_TOKEN: "x", CODEX_API_KEY: "x" };
    return { at: Date.now(), clis, local, providers: buildProviders({ clis, local, env, home: HOME, platform: "linux", exists: NONE, telemetry: opts.telemetry, authFailedClis: opts.authFailedClis }) };
  };
  return st;
}
const FAST_TERM = { resolveCommand: async () => ({ file: process.execPath, args: ["-e", "setTimeout(() => {}, 150)"], label: "fake" }) };

describe("v1.2.22 server: POST /api/setup/recheck, runtime auth failures, terminal exit, mutedSignInClis", () => {
  let demo; let sim;
  const call = (p, body, { token = demo.app.accessToken, method = "POST" } = {}) => fetch(demo.url + p, { method, headers: { "content-type": "application/json", ...(token ? { "x-hivemind-token": token } : {}) }, body: JSON.stringify(body ?? {}) });
  const qwenOf = async () => (await (await fetch(`${demo.url}/api/providers`, { headers: { "x-hivemind-token": demo.app.accessToken } })).json()).providers.find((p) => p.id === "qwen");
  before(async () => {
    sim = signInDemo();
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, discover: sim.discover, terminalOptions: FAST_TERM } });
  });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("discovery receives a telemetry snapshot + authFailedClis; unsigned qwen is needsSignIn in /api/providers", async () => {
    const q = await qwenOf();
    assert.equal(q.needsSignIn, true); assert.equal(q.signedIn, false); assert.equal(q.available, false); assert.equal(q.installed, true);
    assert.ok(sim.calls.every((c) => Array.isArray(c.authFailedClis)));
  });
  test("recheck is token-protected, JSON-only, and returns the fresh providers snapshot", async () => {
    assert.equal((await call("/api/setup/recheck", {}, { token: null })).status, 401);
    assert.equal((await fetch(`${demo.url}/api/setup/recheck`, { method: "POST", headers: { "x-hivemind-token": demo.app.accessToken }, body: "x" })).status, 415);
    sim.qwenSigned = true;
    const r = await call("/api/setup/recheck", {});
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true); assert.ok(Array.isArray(j.providers) && Array.isArray(j.order) && j.modelCatalog);
    const q = j.providers.find((p) => p.id === "qwen");
    assert.equal(q.needsSignIn, false); assert.equal(q.available, true);
    assert.ok(sim.calls.at(-1).telemetry, "the re-detection ran with the fresh usage snapshot");
  });
  test("a runtime auth error hides the CLI at once; recheck clears it", async () => {
    sim.qwenSigned = true;
    demo.app.orchestrator.noteAuthFailure({ id: "qwen", cli: "qwen" }, { ok: false, error: "Error: not authenticated - please sign in" });
    assert.equal((await qwenOf()).needsSignIn, true, "the runtime failure overrides the positive detection");
    assert.deepEqual(sim.calls.at(-1).authFailedClis, ["qwen"]);
    const j = await (await call("/api/setup/recheck", {})).json();
    assert.equal(j.providers.find((p) => p.id === "qwen").needsSignIn, false);
    assert.deepEqual(sim.calls.at(-1).authFailedClis, []);
  });
  test("a CLI Terminal session exit clears that CLI's auth failure and re-detects (zero extra clicks)", async () => {
    sim.qwenSigned = true;
    demo.app.orchestrator.noteAuthFailure({ id: "qwen", cli: "qwen" }, { ok: false, stderr: "401 Unauthorized" });
    assert.equal((await qwenOf()).needsSignIn, true);
    const n = sim.calls.length;
    const s = await (await call("/api/terminal/start", { kind: "qwen" })).json();
    assert.equal(s.kind, "qwen");
    await demo.app.terminal.session.exited;
    const t0 = Date.now(); while (Date.now() - t0 < 5000 && !sim.calls.slice(n).some((c) => !c.authFailedClis.includes("qwen"))) await sleep(30);
    assert.equal((await qwenOf()).needsSignIn, false);
  });
  test("settings.mutedSignInClis: default [], validated, saved", async () => {
    assert.deepEqual(demo.app.store.state.settings.mutedSignInClis, []);
    const ok = await call("/api/settings", { mutedSignInClis: ["qwen", "qwen", "copilot"] });
    assert.equal(ok.status, 200); assert.deepEqual((await ok.json()).mutedSignInClis, ["qwen", "copilot"]);
    assert.equal((await call("/api/settings", { mutedSignInClis: ["aider"] })).status, 400);
    assert.equal((await call("/api/settings", { mutedSignInClis: "qwen" })).status, 400);
    assert.deepEqual(demo.app.store.state.settings.mutedSignInClis, ["qwen", "copilot"], "a rejected patch changes nothing");
    assert.equal((await call("/api/settings", { mutedSignInClis: [] })).status, 200);
  });
});

// ------------------------------------------------------------------ static wiring + version
describe("v1.2.22 static wiring", () => {
  const idx = read("server", "index.mjs"); const app = read("web", "app.js"); const css = read("web", "styles.css");
  test("server: authFailedClis Set, recheck route, terminal onExit, orchestrator onAuthError", () => {
    assert.match(idx, /const authFailedClis = new Set\(\);/);
    assert.match(idx, /if \(m === "POST" && p === "\/api\/setup\/recheck"\) \{/);
    assert.match(idx, /authFailedClis\.clear\(\);/);
    assert.match(idx, /if \(cli\) authFailedClis\.delete\(cli\); else authFailedClis\.clear\(\);/);
    assert.match(idx, /onAuthError: \(info\) => markAuthFailed\(info\)/);
    assert.match(idx, /broadcast\("providers", \{ reason, cli, \.\.\.p \}\)/);
  });
  test("UI: sign-in bar (title, chips, mute, Recheck), footer button, providers SSE", () => {
    const sb = app.slice(app.indexOf("function renderSetupBar()"), app.indexOf("async function setupSignIn("));
    assert.match(sb, /Sign in needed/);
    assert.match(sb, /data-setup-cli="\$\{esc\(cli\)\}"/); assert.match(sb, /data-mute-signin="\$\{esc\(cli\)\}"/);
    assert.match(sb, /data-recheck-signin data-tip="Re-check sign-in status now">Recheck<\/button>/);
    assert.match(sb, /Hide reminder for \$\{name\}/);
    assert.match(app, /api\("\/api\/setup\/recheck", \{\}\)/);
    assert.match(app, /const \{ quota, unmetered, hidden, needsSignIn, needsApiKey, notInstalled \} = splitModelGroups\(all\);/);
    assert.match(app, /<button type="button" class="models-signin-btn" data-open-signin="\$\{esc\(signClis\[0\]\)\}"/);
    assert.match(app, /on\("providers", \(\) => providersSoon\(\)\);/);
    assert.match(css, /\.setup-bar \.sb-title-signin \{/); assert.match(css, /\.models-hidden \.models-signin-btn \{/);
  });
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    assert.match(pkg.scripts.test, /tests\/v1222_signin_prompts\.test\.mjs/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.22") > 0 && cl.indexOf("## v1.2.22") < cl.indexOf("## v1.2.21"));
    const entry = cl.slice(cl.indexOf("## v1.2.22"), cl.indexOf("## v1.2.21"));
    for (const s of ["Sign in needed", "Recheck", "Sign in: <CLI>", "/api/setup/recheck", "mutedSignInClis", "never reads"]) assert.ok(entry.includes(s), s);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });
  test("no personal paths in the new files", () => {
    assert.doesNotMatch(read("tests", "v1222_signin_prompts.test.mjs"), /[A-Z]:\\\\Users\\\\|\/Users\/|\/home\//);
  });
});

// ------------------------------------------------------------------ real headless Chrome
const BROWSER = findBrowser();
const BAR = "#setupBar";

describe("v1.2.22 real headless Chrome: Sign-In prompt bar + Model Controls footer", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let page; let sim; const signInCalls = [];
  const barState = () => page.evaluate(`(() => { const b = document.querySelector("${BAR}"); return { hidden: b.hidden, mode: b.dataset.mode || null, title: b.querySelector(".sb-title")?.textContent || null,
    chips: [...b.querySelectorAll("[data-signin-cli]")].map((c) => c.dataset.signinCli), act: b.querySelector('[data-setup-cli="qwen"]')?.textContent || null,
    mute: b.querySelector('[data-mute-signin="qwen"]')?.dataset.tip || null, recheck: b.querySelector("[data-recheck-signin]")?.textContent || null }; })()`);
  before(async () => {
    sim = signInDemo();
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: {
      requireAuth: true, discover: sim.discover, terminalOptions: FAST_TERM,
      launchSignIn: (cli, binPath, { onExit }) => { signInCalls.push({ cli, binPath, onExit }); return { ok: true, mode: "external", cli, label: "Qwen Code", command: "qwen", pid: 4242 }; },
    } });
    // the first-launch installer bar was dismissed long ago: the live sign-in bar must still appear
    demo.app.store.state.setupPreset = { selectedClis: ["claude", "qwen"], localModels: false, appliedAt: Date.now(), dismissed: true };
    demo.app.store.save();
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1600, height: 1000 });
    await page.evaluate(`window.__hmd.dock.openPanel("models"); true`);
    await page.waitFor(`!document.querySelector("${BAR}").hidden && document.querySelector("#models .models-signin-btn")`, 10000);
  });
  after(async () => { const removed = await page?.close(); assert.notEqual(removed, false, "temp Chrome profile removed"); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("unsigned qwen: #setupBar shows 'Sign in needed' + 'Sign in · qwen' + mute + Recheck, even with setupPreset dismissed", async () => {
    const r = await barState();
    assert.equal(r.hidden, false); assert.equal(r.mode, "signin"); assert.equal(r.title, "Sign in needed");
    assert.deepEqual(r.chips, ["qwen"], "only the CLI that is waiting (claude / codex / agy are signed in)");
    assert.equal(r.act, "Sign in · qwen"); assert.equal(r.mute, "Hide reminder for Qwen Code"); assert.equal(r.recheck, "Recheck");
    const color = await page.evaluate(`getComputedStyle(document.querySelector("${BAR} .sb-title")).color`);
    assert.notEqual(color, await page.evaluate(`getComputedStyle(document.body).color`), "amber title, not plain text color");
  });
  test("#models hides qwen's card and shows the clickable amber 'Sign in: Qwen Code' footer button", async () => {
    const r = await page.evaluate(`(() => { const b = document.querySelector("#models .models-signin-btn"); return { qwen: document.querySelectorAll('#models .mcard[data-id="qwen"]').length,
      text: b?.textContent, cli: b?.dataset.openSignin, tag: b?.tagName, type: b?.type, bg: b ? getComputedStyle(b).backgroundColor : null, cursor: b ? getComputedStyle(b).cursor : null }; })()`);
    assert.equal(r.qwen, 0); assert.equal(r.text, "Sign in: Qwen Code"); assert.equal(r.cli, "qwen"); assert.equal(r.tag, "BUTTON"); assert.equal(r.type, "button");
    assert.equal(r.cursor, "pointer"); assert.match(r.bg, /rgba\(245, 158, 11/);
  });
  test("mute hides qwen from #setupBar (falls back to the dismissed installer bar = hidden) and saves mutedSignInClis", async () => {
    await page.evaluate(`document.querySelector('${BAR} [data-mute-signin="qwen"]').click(); true`);
    await page.waitFor(`document.querySelector("${BAR}").hidden`, 5000);
    const t0 = Date.now(); while (Date.now() - t0 < 4000 && !demo.app.store.state.settings.mutedSignInClis.includes("qwen")) await sleep(30);
    assert.deepEqual(demo.app.store.state.settings.mutedSignInClis, ["qwen"]);
    assert.equal(await page.evaluate(`!!document.querySelector("#models .models-signin-btn")`), true, "the footer button stays as the way back");
  });
  test("'Sign in: Qwen Code' launches an interactive sign-in window and un-mutes the reminder", async () => {
    const beforeCount = signInCalls.length;
    await page.evaluate(`document.querySelector("#models .models-signin-btn").click(); true`);
    const t0 = Date.now(); while (Date.now() - t0 < 5000 && signInCalls.length === beforeCount) await sleep(30);
    assert.equal(signInCalls.at(-1)?.cli, "qwen", "POST /api/setup/signin launched qwen in a real interactive terminal");
    const t1 = Date.now(); while (Date.now() - t1 < 4000 && demo.app.store.state.settings.mutedSignInClis.length) await sleep(30);
    assert.deepEqual(demo.app.store.state.settings.mutedSignInClis, []);
    await page.waitFor(`!document.querySelector("${BAR}").hidden && document.querySelector('${BAR} [data-signin-cli="qwen"]')`, 5000);
  });
  test("once qwen reports signed in, #setupBar hides and Qwen Code appears under 'Budget, BYOK & Local'", async () => {
    sim.qwenSigned = true;
    await page.evaluate(`document.querySelector("${BAR} [data-recheck-signin]").click(); true`);
    await page.waitFor(`document.querySelector("${BAR}").hidden && document.querySelector('#models .models-compact .mcard[data-id="qwen"]')`, 10000);
    const r = await page.evaluate(`(() => { const grid = document.querySelector("#models .models-compact"); return { head: grid.previousElementSibling?.textContent,
      btn: !!document.querySelector("#models .models-signin-btn"), title: document.querySelector('#models .mcard[data-id="qwen"] .mc-name')?.textContent }; })()`);
    assert.equal(r.head, "Budget, BYOK & Local"); assert.equal(r.btn, false); assert.equal(r.title, "Qwen Code");
  });
  test("with nothing waiting, an undismissed installer preset falls back to the classic 'Installer setup' bar", async () => {
    demo.app.store.state.setupPreset = { ...demo.app.store.state.setupPreset, dismissed: false };
    demo.app.store.save(); demo.app.broadcast("settings", {});
    await page.waitFor(`!document.querySelector("${BAR}").hidden`, 6000);
    const r = await barState();
    assert.equal(r.mode, null); assert.equal(r.title, "Installer setup"); assert.deepEqual(r.chips, []);
  });
});
