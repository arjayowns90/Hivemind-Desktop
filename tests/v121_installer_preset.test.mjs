// Hivemind Desktop v1.2.1: NSIS "Select Installed AI CLIs" installer page (src-tauri/nsis/hooks.nsh) + the one-time
// first-launch preset loader (applyInstallerPreset) + the dismissible setup bar (POST /api/setup/dismiss).
// Fully offline; every data / home folder is a temp dir.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  StateStore, applyInstallerPreset, parseInstallerPreset, normalizeSetupPreset, defaultDataDir,
  INSTALLER_PRESET_FILE, PRESET_CLI_KEYS, PRESET_PROVIDER_MAP,
} from "../server/state_store.mjs";
import { PROVIDER_CATALOG, DEFAULT_ORDER, KNOWN_CLIS } from "../server/discovery.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v121-preset-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const writePreset = (dir, obj) => { const f = path.join(dir, INSTALLER_PRESET_FILE); fs.writeFileSync(f, typeof obj === "string" ? obj : JSON.stringify(obj)); return f; };
const readPreset = (dir) => JSON.parse(fs.readFileSync(path.join(dir, INSTALLER_PRESET_FILE), "utf8"));
const newStore = (dir) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json") });
const GB = 1024 ** 3;

// ============================================================ NSIS installer page
describe("v1.2.1 installer: NSIS CLI selector page", () => {
  const nsh = read("src-tauri", "nsis", "hooks.nsh");

  test("tauri.conf.json wires bundle.windows.nsis.installerHooks to ./nsis/hooks.nsh (Tauri 2 schema key)", () => {
    const conf = JSON.parse(read("src-tauri", "tauri.conf.json"));
    assert.equal(conf.bundle.windows.nsis.installerHooks, "./nsis/hooks.nsh");
    assert.ok(fs.existsSync(path.join(ROOT, "src-tauri", conf.bundle.windows.nsis.installerHooks)));
    assert.deepEqual(conf.bundle.targets, ["nsis"]);
  });

  test("defines NSIS_HOOK_PREFINISHPAGE with a custom page + CliSelectPageCreate / CliSelectPageLeave inside it", () => {
    const m = nsh.match(/!macro NSIS_HOOK_PREFINISHPAGE([\s\S]*?)\n!macroend/);
    assert.ok(m, "PREFINISHPAGE macro");
    const body = m[1];
    assert.match(body, /^\s*Page custom CliSelectPageCreate CliSelectPageLeave\s*$/m);
    // Functions + Vars live INSIDE the macro: it is inserted after Tauri declares $PassiveMode / $UpdateMode.
    assert.match(body, /Function CliSelectPageCreate[\s\S]*FunctionEnd/);
    assert.match(body, /Function CliSelectPageLeave[\s\S]*FunctionEnd/);
    assert.match(body, /IfSilent 0 \+2\s+Abort/);
    assert.match(body, /\$PassiveMode = 1/);
    assert.match(body, /MUI_HEADER_TEXT "Select Installed AI CLIs" "Choose the CLIs already installed on this PC to pre-configure Hivemind Desktop\."/);
    assert.match(body, /nsDialogs::Create 1018/);
    assert.match(body, /Selected CLIs are automatically configured on first launch\. Any CLI that still needs signing in will show a 1-click sign-in prompt inside Hivemind Desktop\./);
  });

  test("standard headers are include-guarded; file is pure ASCII", () => {
    assert.match(nsh, /!ifndef LOGICLIB\s+!include LogicLib\.nsh\s+!endif/);
    assert.match(nsh, /!ifndef NSDIALOGS_INCLUDED\s+!include nsDialogs\.nsh\s+!endif/);
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(nsh), "ASCII only");
  });

  test("detection is read-only: IfFileExists / SearchPath only, zero child processes", () => {
    assert.doesNotMatch(nsh, /\b(ExecWait|ExecShell|ExecShellWait|nsExec|ExecDos|Exec)\b/);
    for (const exe of ["agy.exe", "claude.exe", "claude.cmd", "codex.exe", "codex.cmd", "qwen.cmd", "qwen.exe", "copilot.cmd", "copilot.exe", "aider.exe", "opencode.cmd", "opencode.exe", "ollama.exe"]) {
      assert.match(nsh, new RegExp(`HMD_DETECT_PATH \\$HmdDet\\w+ "${exe.replace(".", "\\.")}"`), exe);
    }
    for (const f of ["$LOCALAPPDATA\\agy\\bin\\agy.exe", "$PROFILE\\.local\\bin\\claude.exe", "$LOCALAPPDATA\\Programs\\claude\\claude.exe", "$APPDATA\\npm\\claude.cmd",
      "$APPDATA\\npm\\codex.cmd", "$LOCALAPPDATA\\Programs\\codex\\codex.exe", "$APPDATA\\npm\\qwen.cmd", "$APPDATA\\npm\\copilot.cmd",
      "$APPDATA\\npm\\opencode.cmd", "$LOCALAPPDATA\\Programs\\Ollama\\ollama.exe", "$LOCALAPPDATA\\Programs\\LM Studio\\LM Studio.exe"]) assert.ok(nsh.includes(`"${f}"`), f);
  });

  test("every CLI gets a checkbox (detected ones pre-checked + tagged) and its id in the JSON", () => {
    assert.match(nsh, /"\$\{LABEL\} \(detected\)"[\s\S]*?\$\{NSD_Check\}/);
    for (const id of PRESET_CLI_KEYS) assert.match(nsh, new RegExp(`HMD_APPEND_CLI \\$HmdCb\\w+ "${id}"`), id);
    const cliPage = nsh.match(/Function CliSelectPageCreate([\s\S]*?)FunctionEnd/)[1];
    assert.equal((cliPage.match(/!insertmacro HMD_CHECKBOX /g) || []).length, 8);
    assert.deepEqual([...PRESET_CLI_KEYS].sort(), [...KNOWN_CLIS].sort(), "installer ids == discovery's CLI ids");
  });

  test("writes the preset into the app's data folder (%APPDATA%\\HivemindDesktop), matching defaultDataDir()", () => {
    const appdata = path.join(tmpRoot, "Roaming");
    const dir = defaultDataDir({ APPDATA: appdata }, "win32");
    assert.equal(path.basename(dir), "HivemindDesktop");
    assert.match(nsh, /CreateDirectory "\$APPDATA\\HivemindDesktop"/);
    assert.match(nsh, /FileOpen \$R2 "\$APPDATA\\HivemindDesktop\\installer_preset\.json" w/);
    assert.ok(nsh.includes(INSTALLER_PRESET_FILE));
  });

  test("JSON written is valid for 0, 1 and all checked boxes (simulates the NSIS comma logic)", () => {
    // v1.3.17: one shared writer (HmdWritePreset, UTF-16LE + BOM) carries chatImport + browserImport.
    const tpl = nsh.match(/FileWriteUTF16LE \$R2 '([^']+)\$\\r\$\\n'/)[1];
    assert.equal(tpl, '{"version":1,"applied":false,"upgrade":$R6,"selectedClis":[$HmdJson],"localModels":$HmdLocal,"chatImport":{"claude":"$R3","codex":"$R4","antigravity":"$R5"},"browserImport":{"browsers":[$HmdBrJson],"bookmarks":$HmdBrBm,"history":$HmdBrHist}}');
    const appendJson = nsh.match(/!macro HMD_APPEND_JSON VAR_JSON CB ID([\s\S]*?)!macroend/)[1];
    assert.match(appendJson, /\$\{If\} \$\{VAR_JSON\} != ""\s+StrCpy \$\{VAR_JSON\} "\$\{VAR_JSON\},"\s+\$\{EndIf\}\s+StrCpy \$\{VAR_JSON\} '\$\{VAR_JSON\}"\$\{ID\}"'/);
    const build = (ids, local) => { let j = ""; for (const id of ids) { if (j !== "") j += ","; j += `"${id}"`; } return tpl.replace("$HmdJson", j).replace("$HmdLocal", local ? "true" : "false").replace(/\$R[345]/g, "").replace("$R6", "false").replace("$HmdBrJson", "").replace("$HmdBrBm", "true").replace("$HmdBrHist", "true"); };
    for (const [ids, local] of [[[], false], [["claude"], true], [[...PRESET_CLI_KEYS], true]]) {
      const parsed = JSON.parse(build(ids, local));
      assert.deepEqual(parsed, { version: 1, applied: false, upgrade: false, selectedClis: ids, localModels: local, chatImport: { claude: "", codex: "", antigravity: "" }, browserImport: { browsers: [], bookmarks: true, history: true } });
      assert.deepEqual(parseInstallerPreset(parsed), { selectedClis: ids, localModels: local, applied: false, chatImport: { claude: "", codex: "", antigravity: "" } });
    }
  });

  test("no personal paths, user names or drive letters in the hook", () => {
    assert.doesNotMatch(nsh, /[A-Za-z]:[\\/]/);
    assert.doesNotMatch(nsh, /\\Users\\/i);
    const user = (() => { try { return os.userInfo().username; } catch { return ""; } })();
    if (user.length >= 3) assert.ok(!nsh.toLowerCase().includes(user.toLowerCase()));
    assert.doesNotMatch(nsh, /\$\{?(USERNAME|USERPROFILE)\b/, "nothing user-identifying ever reaches the JSON");
  });
});

// ============================================================ preset loader
describe("v1.2.1 installer preset: applyInstallerPreset", () => {
  test("maps every installer id to real provider seats", () => {
    for (const ids of Object.values(PRESET_PROVIDER_MAP)) for (const id of ids) assert.ok(PROVIDER_CATALOG[id], id);
    assert.deepEqual(PRESET_PROVIDER_MAP.agy, ["gclaude", "gemini"]);
    assert.deepEqual(PRESET_PROVIDER_MAP.claude, ["claude", "fable"]);
    assert.equal(PRESET_PROVIDER_MAP.gemini, undefined, "v1.2.4: standalone Gemini CLI removed");
    assert.deepEqual(PRESET_PROVIDER_MAP.local, ["ollama", "lmstudio"]);
    const all = new Set(Object.values(PRESET_PROVIDER_MAP).flat());
    for (const id of Object.keys(PROVIDER_CATALOG)) assert.ok(all.has(id), `${id} reachable from the installer page`);
  });

  test("parseInstallerPreset keeps known ids only (deduped, canonical order) and a strict boolean localModels", () => {
    assert.deepEqual(parseInstallerPreset({ selectedClis: ["codex", "bogus", "agy", "codex"], localModels: "yes" }), { selectedClis: ["agy", "codex"], localModels: false, applied: false });
    for (const bad of [null, [], "x", {}, { selectedClis: "claude" }]) assert.equal(parseInstallerPreset(bad), null);
    assert.equal(normalizeSetupPreset({ selectedClis: 3 }), null);
  });

  test("applies ONCE: selected first + never SAVE, unselected -> SAVE, setupPreset stored, file marked applied", () => {
    const dir = tmp("apply");
    writePreset(dir, { version: 1, applied: false, selectedClis: ["agy", "codex"], localModels: false });
    const store = newStore(dir);
    const r = applyInstallerPreset(store, { now: () => 1234 });
    assert.equal(r.status, "applied");
    assert.deepEqual(r.selectedClis, ["agy", "codex"]);
    const st = store.state;
    assert.deepEqual(st.order.slice(0, 3).sort(), ["codex", "gclaude", "gemini"]);
    assert.deepEqual(new Set(st.order), new Set(DEFAULT_ORDER), "order keeps every provider");
    for (const id of ["claude", "fable", "qwen", "copilot", "aider", "opencode", "ollama", "lmstudio"]) assert.equal(st.priorities[id], "save", id);
    assert.equal(st.priorities.gemini, "normal", "a selected seat that defaults to SAVE is lifted to normal");
    for (const id of ["gclaude", "codex"]) assert.notEqual(st.priorities[id], "save", id);
    assert.deepEqual(st.setupPreset, { selectedClis: ["agy", "codex"], localModels: false, appliedAt: 1234, dismissed: false });
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    assert.deepEqual(onDisk.setupPreset, st.setupPreset);
    assert.deepEqual(readPreset(dir), { version: 1, applied: true, selectedClis: ["agy", "codex"], localModels: false, appliedAt: 1234 });
  });

  test("second boot never overwrites the user's own changes", () => {
    const dir = tmp("second");
    writePreset(dir, { version: 1, applied: false, selectedClis: ["claude"], localModels: true });
    const s1 = newStore(dir);
    assert.equal(applyInstallerPreset(s1).status, "applied");
    s1.setPriority({ id: "codex", prio: "burn", order: ["codex"] }); // user edits after first launch
    const s2 = newStore(dir);
    assert.equal(applyInstallerPreset(s2).status, "already_applied");
    assert.equal(s2.state.priorities.codex, "burn");
    assert.equal(s2.state.order[0], "codex");
    assert.equal(s2.state.setupPreset.localModels, true);
  });

  test("v1.2.3: HmdWritePreset writes upgrade:true only for an in-place upgrade ($HmdInPlaceUpgrade = 1)", () => {
    const fn = read("src-tauri", "nsis", "hooks.nsh").match(/Function HmdWritePreset\r?\n([\s\S]*?)FunctionEnd/)[1];
    assert.match(fn, /StrCpy \$R6 "false"[\s\S]*\$\{If\} \$HmdInPlaceUpgrade = 1\s+StrCpy \$R6 "true"/);
    assert.equal((fn.match(/\bPush\b/g) || []).length, (fn.match(/\bPop\b/g) || []).length, "push / pop balanced");
  });

  test("v1.2.3 fresh install (upgrade:false, no prior setupPreset) still applies selectedClis / localModels", () => {
    const dir = tmp("fresh");
    writePreset(dir, { version: 1, applied: false, upgrade: false, selectedClis: ["codex"], localModels: false });
    const s = newStore(dir);
    const r = applyInstallerPreset(s, { now: () => 5 });
    assert.equal(r.status, "applied"); assert.equal(r.upgrade, false);
    assert.equal(s.state.order[0], "codex");
    assert.equal(s.state.priorities.claude, "save");
    assert.deepEqual(s.state.setupPreset, { selectedClis: ["codex"], localModels: false, appliedAt: 5, dismissed: false });
  });

  test("v1.2.3 upgrade (upgrade:true) keeps the user's priorities, order and dismissed setup bar", () => {
    const dir = tmp("upgrade");
    writePreset(dir, { version: 1, applied: false, selectedClis: ["claude"], localModels: false });
    const s1 = newStore(dir);
    applyInstallerPreset(s1);
    s1.setPriority({ id: "codex", prio: "burn", order: ["codex", "qwen"] }); // the user's own routing after first launch
    s1.setPriority({ id: "qwen", prio: "normal" });
    s1.dismissSetupPreset();
    const before = JSON.parse(JSON.stringify({ priorities: s1.state.priorities, order: s1.state.order, setupPreset: s1.state.setupPreset }));
    // the upgrade installer (interactive, CLI page re-ticked differently) writes a fresh, unapplied preset
    writePreset(dir, { version: 1, applied: false, upgrade: true, selectedClis: ["qwen"], localModels: true });
    const s2 = newStore(dir);
    const r = applyInstallerPreset(s2, { now: () => 99 });
    assert.equal(r.status, "applied"); assert.equal(r.upgrade, true); assert.deepEqual(r.providers, []);
    assert.deepEqual(s2.state.priorities, before.priorities);
    assert.deepEqual(s2.state.order, before.order);
    assert.deepEqual(s2.state.setupPreset, before.setupPreset, "dismissed bar stays dismissed, original selection kept");
    assert.equal(readPreset(dir).applied, true);
  });

  test("v1.2.3 an existing setupPreset is never re-applied, even without the upgrade flag (older installers)", () => {
    const dir = tmp("existing");
    writePreset(dir, { version: 1, applied: false, selectedClis: ["claude"], localModels: false });
    const s1 = newStore(dir);
    applyInstallerPreset(s1);
    s1.setPriority({ id: "claude", prio: "save" });
    writePreset(dir, { version: 1, applied: false, selectedClis: ["codex"], localModels: false });
    const s2 = newStore(dir);
    const order = [...s2.state.order];
    assert.equal(applyInstallerPreset(s2).status, "applied");
    assert.equal(s2.state.priorities.claude, "save", "user SAVE is never flipped to normal");
    assert.deepEqual(s2.state.order, order);
    assert.deepEqual(s2.state.setupPreset.selectedClis, ["claude"]);
  });

  test("v1.2.3 upgrade from a version without setupPreset never shows the setup bar and never resorts routing", () => {
    const dir = tmp("upgrade-legacy");
    const s0 = newStore(dir);
    s0.setPriority({ id: "aider", prio: "burn", order: ["aider"] });
    writePreset(dir, { version: 1, applied: false, upgrade: true, selectedClis: ["codex"], localModels: false });
    const s = newStore(dir);
    const order = [...s.state.order]; const prios = { ...s.state.priorities };
    applyInstallerPreset(s);
    assert.deepEqual(s.state.order, order); assert.deepEqual(s.state.priorities, prios);
    assert.equal(s.state.setupPreset.dismissed, true);
  });

  test("localModels selects ollama + lmstudio; nothing ticked keeps the defaults (never SAVE-everything)", () => {
    const dir = tmp("local");
    writePreset(dir, { version: 1, applied: false, selectedClis: [], localModels: true });
    const s = newStore(dir);
    applyInstallerPreset(s);
    assert.deepEqual(s.state.order.slice(0, 2), ["ollama", "lmstudio"]);
    assert.equal(s.state.priorities.claude, "save");
    assert.notEqual(s.state.priorities.ollama, "save");

    const none = tmp("none");
    writePreset(none, { version: 1, applied: false, selectedClis: [], localModels: false });
    const s2 = newStore(none);
    assert.equal(applyInstallerPreset(s2).status, "applied");
    assert.deepEqual(s2.state.priorities, {});
    assert.deepEqual(s2.state.order, DEFAULT_ORDER);
    assert.equal(readPreset(none).applied, true);
  });

  test("missing / corrupt / empty / wrong-shape files are ignored safely (no throw, no state change)", () => {
    const dir = tmp("missing");
    assert.equal(applyInstallerPreset(newStore(dir)).status, "missing");
    for (const [i, text] of ["", "{not json", "null", "[]", '{"selectedClis":"claude"}', "﻿"].entries()) {
      const d = tmp(`bad${i}`);
      writePreset(d, text);
      const s = newStore(d);
      const r = applyInstallerPreset(s);
      assert.equal(r.status, "invalid", JSON.stringify(text));
      assert.equal(s.state.setupPreset, undefined);
      assert.deepEqual(s.state.priorities, {});
      assert.equal(fs.readFileSync(path.join(d, INSTALLER_PRESET_FILE), "utf8"), text, "left untouched");
    }
    const bom = tmp("bom");
    writePreset(bom, "﻿" + JSON.stringify({ version: 1, applied: false, selectedClis: ["qwen"], localModels: false }));
    assert.equal(applyInstallerPreset(newStore(bom)).status, "applied", "a UTF-8 BOM is tolerated");
  });

  test("a malformed stored setupPreset is dropped on load", () => {
    const dir = tmp("malformed");
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ setupPreset: { selectedClis: "x" } }));
    assert.equal(newStore(dir).state.setupPreset, undefined);
  });
});

// ============================================================ server + UI
describe("v1.2.1 installer preset: server startup, GET /api/state, POST /api/setup/dismiss", () => {
  const boot = (data) => startServer({
    port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: false, homeDir: tmp("home"), runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" },
  });
  const post = (app, p, body) => fetch(app.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  test("startup applies <dataDir>/installer_preset.json; dismissal persists across restarts", async () => {
    const data = tmp("srv");
    writePreset(data, { version: 1, applied: false, selectedClis: ["claude", "codex"], localModels: false });
    let app = await boot(data);
    try {
      assert.equal(app.installerPreset.status, "applied");
      const st = await (await fetch(app.url + "/api/state")).json();
      assert.deepEqual(st.setupPreset.selectedClis, ["claude", "codex"]);
      assert.equal(st.setupPreset.dismissed, false);
      assert.equal(st.priorities.qwen, "save");
      const r = await post(app, "/api/setup/dismiss", {});
      assert.equal(r.status, 200);
      assert.equal((await r.json()).setupPreset.dismissed, true);
    } finally { await app.close(); }
    app = await boot(data);
    try {
      assert.equal(app.installerPreset.status, "already_applied");
      const st = await (await fetch(app.url + "/api/state")).json();
      assert.equal(st.setupPreset.dismissed, true, "stays hidden after a restart");
      assert.equal(readPreset(data).applied, true);
    } finally { await app.close(); }
  });

  test("dismiss without a preset is a harmless no-op; non-JSON content-type is refused", async () => {
    const app = await boot(tmp("srv-none"));
    try {
      assert.equal(app.installerPreset.status, "missing");
      const st = await (await fetch(app.url + "/api/state")).json();
      assert.equal(st.setupPreset, undefined);
      const r = await post(app, "/api/setup/dismiss", {});
      assert.deepEqual(await r.json(), { ok: true, setupPreset: null });
      const bad = await fetch(app.url + "/api/setup/dismiss", { method: "POST", body: "x" });
      assert.equal(bad.status, 415);
    } finally { await app.close(); }
  });

  test("UI: setup bar sits at the top of the Chat pane with Ready / Sign in / Not found states + dismiss", () => {
    const html = read("web", "index.html"); const app = read("web", "app.js"); const css = read("web", "styles.css");
    const chat = html.slice(html.indexOf('id="view-chat"'), html.indexOf('id="chatScroll"'));
    assert.match(chat, /id="setupBar"[^>]*hidden/);
    assert.match(app, /function renderSetupBar\(\)/);
    assert.match(app, /✓ Ready/);
    assert.match(app, /agy: \["Antigravity", "agy login"\]/);
    assert.match(app, /codex: \["Codex", "codex login"\]/);
    assert.match(app, /api\("\/api\/setup\/dismiss", \{\}\)/);
    assert.match(app, /settings\.open\("clis"\)/);
    assert.match(app, /setTab\("terminal"\)/);
    assert.match(css, /\.setup-bar \{/);
  });

  test("demo / screenshot server never shows the setup bar (fresh temp data dir, no installer preset)", () => {
    const demo = read("scripts", "demo_server.mjs");
    assert.doesNotMatch(demo, /installer_preset|setupPreset/);
    assert.match(demo, /mkdtempSync/);
  });

  test("this suite is part of npm test", () => {
    assert.match(JSON.parse(read("package.json")).scripts.test, /tests\/v121_installer_preset\.test\.mjs/);
  });
});
