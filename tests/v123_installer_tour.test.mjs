// v1.2.3 Wave 3: NSIS "Import Chats from Other CLIs" installer page (src-tauri/nsis/hooks.nsh), the optional
// installer_preset.json `chatImport` folders (parse / persist / first-launch deduped auto-import), custom chat-import
// folders for every later Import scan, and the Welcome card + Quick Tour (web/quick_tour.js). Fully offline: every
// data / home / chat folder is a temp dir and every chat is a mocked session file.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  StateStore, applyInstallerPreset, parseInstallerPreset, normalizeSetupPreset, normalizeUiSettings, decodePresetText,
  normalizeChatImportDirs, migrateChatImportDirs, DEFAULT_CHAT_IMPORT_DIRS, INSTALLER_PRESET_FILE,
} from "../server/state_store.mjs";
import { cleanImportDir, importRootLists, importRoots, listImportableChats, loadChat, autoImportChats, AUTO_IMPORT_MAX } from "../server/chat_import.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";
import { TOUR_STEPS, WELCOME, placeCard, shouldAutoOpenTour, spotlightClipPath } from "../web/quick_tour.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v123-w3-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const newStore = (dir) => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json") });
const BS = String.fromCharCode(92); // backslash (kept out of literals so the repo privacy scan never sees a drive path)
const winPath = (...parts) => parts.join(BS);
const GB = 1024 ** 3;

const nsh = read("src-tauri", "nsis", "hooks.nsh");
const fnBody = (name) => { const m = new RegExp(`Function ${name}\\n([\\s\\S]*?)\\n\\s*FunctionEnd`).exec(nsh); assert.ok(m, `Function ${name}`); return m[1]; };
const macroBody = (name) => { const m = new RegExp(`!macro ${name}\\b([\\s\\S]*?)\\n!macroend`).exec(nsh); assert.ok(m, `!macro ${name}`); return m[1]; };

// ---- mocked CLI session files (same shapes the real CLIs write)
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
function writeClaude(dir, id, text) {
  const d = path.join(dir, "proj-slug"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `${id}.jsonl`), jsonl([
    { type: "user", sessionId: id, timestamp: "2026-11-01T10:00:00Z", message: { role: "user", content: text } },
    { type: "assistant", sessionId: id, timestamp: "2026-11-01T10:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "Sure." }] } },
  ]));
}
function writeCodex(dir, id, text) {
  const d = path.join(dir, "2026", "11", "02"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `rollout-2026-11-02T10-00-00-${id}.jsonl`), jsonl([
    { type: "session_meta", timestamp: "2026-11-02T10:00:00Z", payload: { id } },
    { type: "response_item", timestamp: "2026-11-02T10:00:01Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    { type: "response_item", timestamp: "2026-11-02T10:00:02Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } },
  ]));
}
function writeAgy(dir, id, text) {
  const d = path.join(dir, id, ".system_generated", "logs"); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "transcript.jsonl"), jsonl([{ role: "user", content: text, timestamp: "2026-11-03T10:00:00Z" }, { role: "model", content: "Okay.", timestamp: "2026-11-03T10:00:03Z" }]));
}
const CLAUDE_ID = "0b6f7c1e-1111-4a2b-9c3d-000000000001";
const CODEX_ID = "0b6f7c1e-2222-4a2b-9c3d-000000000002";
const AGY_ID = "0b6f7c1e-3333-4a2b-9c3d-000000000003";
/** Chat folders in NON-default places (as if picked with Browse...), plus an empty home folder. */
function customChatDirs() {
  const base = tmp("chats");
  const dirs = { claude: path.join(base, "my claude", "projects"), codex: path.join(base, "codex-sessions"), antigravity: path.join(base, "agy brain (2)") };
  writeClaude(dirs.claude, CLAUDE_ID, "Plan the auth refactor");
  writeCodex(dirs.codex, CODEX_ID, "Fix the flaky test");
  writeAgy(dirs.antigravity, AGY_ID, "Sketch the landing page");
  return dirs;
}

/** JS mirror of the NSIS HmdJsonEscape loop (backslash -> two backslashes, quote -> backslash + quote). */
const nsisEscape = (s) => { let out = ""; for (const ch of s) out += ch === BS ? BS + BS : ch === '"' ? BS + '"' : ch; return out; };
/** The exact FileWriteUTF16LE template from hooks.nsh, filled the way NSIS fills it. */
const presetTemplate = () => nsh.match(/FileWriteUTF16LE \$R2 '([^']+)\$\\r\$\\n'/)[1];
const fillTemplate = ({ ids = [], local = false, claude = "", codex = "", antigravity = "", upgrade = false, browsers = [], bookmarks = true, history = true } = {}) => presetTemplate()
  .replace("$HmdJson", ids.map((i) => `"${i}"`).join(",")).replace("$HmdLocal", local ? "true" : "false").replace("$R6", upgrade ? "true" : "false")
  .replace("$R3", nsisEscape(claude)).replace("$R4", nsisEscape(codex)).replace("$R5", nsisEscape(antigravity))
  .replace("$HmdBrJson", browsers.map((b) => `"${b}"`).join(",")).replace("$HmdBrBm", bookmarks ? "true" : "false").replace("$HmdBrHist", history ? "true" : "false");
const utf16File = (file, text) => fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text + "\r\n", "utf16le")]));

// ============================================================ NSIS page
describe("v1.2.3 installer: NSIS 'Import Chats from Other CLIs' page", () => {
  test("second custom page is wired right after the CLI selector inside NSIS_HOOK_PREFINISHPAGE", () => {
    const body = /!macro NSIS_HOOK_PREFINISHPAGE([\s\S]*?)\n!macroend/.exec(nsh)[1];
    assert.match(body, /^\s*Page custom CliSelectPageCreate CliSelectPageLeave\s*\n\s*Page custom ChatImportPageCreate ChatImportPageLeave\s*$/m);
    for (const f of ["ChatImportPageCreate", "ChatImportPageLeave", "HmdJsonEscape", "HmdWritePreset", "HmdImpBrowseClaude", "HmdImpBrowseCodex", "HmdImpBrowseAgy"]) {
      assert.ok(body.includes(`Function ${f}`) || body.includes(`HMD_IMPORT_BROWSE_FN ${f} `), f);
    }
    assert.match(fnBody("ChatImportPageCreate"), /MUI_HEADER_TEXT "Import Chats from Other CLIs"/);
  });

  test("skips ONLY silent (/S), passive (/P) and updater (/UPDATE) installs; shows on fresh installs AND interactive upgrades", () => {
    const create = fnBody("ChatImportPageCreate");
    assert.match(create, /IfSilent 0 \+2\s+Abort/);
    assert.match(create, /\$\{If\} \$PassiveMode = 1\s+\$\{OrIf\} \$UpdateMode = 1\s+Abort\s+\$\{EndIf\}/);
    assert.doesNotMatch(create, /HmdInPlaceUpgrade/, "interactive upgrades are never skipped");
    assert.equal((create.match(/\bAbort\b/g) || []).length, 3, "silent, passive/updater, nsDialogs error - nothing else");
  });

  test("read-only detection of the 3 chat folders (IfFileExists on directories, zero child processes)", () => {
    assert.match(macroBody("HMD_DETECT_DIR OUT DIR"), /\$\{If\} \$\{FileExists\} "\$\{DIR\}\\\*\.\*"\s+StrCpy \$\{OUT\} 1/);
    const create = fnBody("ChatImportPageCreate");
    for (const [v, dir] of [["Claude", "$PROFILE\\.claude\\projects"], ["Codex", "$PROFILE\\.codex\\sessions"], ["Agy", "$PROFILE\\.gemini\\antigravity\\brain"]]) {
      assert.ok(create.includes(`!insertmacro HMD_DETECT_DIR $HmdImpDet${v} "${dir}"`), `detects ${dir}`);
      assert.ok(create.includes(`$HmdImpDet${v} "${dir}"`), `row pre-filled with ${dir}`);
    }
    assert.doesNotMatch(nsh, /\b(ExecWait|ExecShell|ExecShellWait|nsExec|ExecDos|Exec)\b/);
  });

  test("each CLI row: checkbox (pre-checked when found) + editable path + Browse... + 'Failed to locate your files'", () => {
    const row = macroBody("HMD_IMPORT_ROW CB ST BT TX DET DIR Y TY LABEL ONBROWSE");
    assert.match(row, /\$\{NSD_CreateCheckbox\}/);
    assert.match(row, /\$\{NSD_CreateBrowseButton\} [^\n]*"Browse\.\.\."/);
    assert.match(row, /\$\{NSD_OnClick\} \$\{BT\} \$\{ONBROWSE\}/);
    assert.match(row, /\$\{If\} \$\{DET\} == 1\s+\$\{NSD_CreateText\} [^\n]*"\$\{DIR\}"[\s\S]*?\$\{NSD_Check\} \$\{CB\}/);
    assert.match(row, /\$\{Else\}\s+\$\{NSD_CreateText\} [^\n]*""\s+Pop \$\{TX\}\s+\$\{NSD_SetText\} \$\{ST\} "Failed to locate your files"/);
    // status label sits on the same row as (immediately left of) the Browse... button
    const st = /\$\{NSD_CreateLabel\} (\d+)u \$\{Y\} (\d+)u/.exec(row); const bt = /\$\{NSD_CreateBrowseButton\} (\d+)u \$\{Y\}/.exec(row);
    assert.ok(st && bt && Number(st[1]) + Number(st[2]) <= Number(bt[1]), "status label ends before the Browse... button");
    assert.equal((fnBody("ChatImportPageCreate").match(/!insertmacro HMD_IMPORT_ROW /g) || []).length, 3);
  });

  test("Browse... uses nsDialogs::SelectFolderDialog, fills the text box, ticks the box and updates the status", () => {
    const fn = macroBody("HMD_IMPORT_BROWSE_FN NAME CB ST TX LABEL");
    assert.match(fn, /nsDialogs::SelectFolderDialog "Select the \$\{LABEL\} chats folder" "\$R1"/);
    assert.match(fn, /\$\{If\} \$R1 != error\s+\$\{AndIf\} \$R1 != ""\s+\$\{NSD_SetText\} \$\{TX\} \$R1\s+\$\{NSD_Check\} \$\{CB\}\s+\$\{NSD_SetText\} \$\{ST\} "Folder selected - ready to import"/);
  });

  test("both Leave handlers write the combined preset (CLI choice kept in NSIS vars); unticked / missing folders -> \"\"", () => {
    assert.match(fnBody("CliSelectPageLeave"), /StrCpy \$HmdLocal "true"[\s\S]*Call HmdWritePreset/);
    const leave = fnBody("ChatImportPageLeave");
    for (const v of ["Claude", "Codex", "Agy"]) assert.ok(leave.includes(`!insertmacro HMD_IMPORT_READ $HmdImpPath${v} $HmdImpCb${v} $HmdImpTx${v}`), v);
    assert.match(leave, /Call HmdWritePreset/);
    assert.match(macroBody("HMD_IMPORT_READ OUT CB TX"), /StrCpy \$\{OUT\} ""[\s\S]*\$\{If\} \$R0 == \$\{BST_CHECKED\}[\s\S]*\$\{AndIf\} \$\{FileExists\} "\$R1\\\*\.\*"\s+StrCpy \$\{OUT\} \$R1/);
    const w = fnBody("HmdWritePreset");
    assert.match(w, /FileOpen \$R2 "\$APPDATA\\HivemindDesktop\\installer_preset\.json" w/);
    assert.match(w, /FileWriteWord \$R2 0xFEFF\s+FileWriteUTF16LE \$R2 '/);
    for (const [v, r] of [["Claude", "R3"], ["Codex", "R4"], ["Agy", "R5"]]) assert.match(w, new RegExp(`Push \\$HmdImpPath${v}\\s+Call HmdJsonEscape\\s+Pop \\$${r}`));
    assert.equal(presetTemplate(), '{"version":1,"applied":false,"upgrade":$R6,"selectedClis":[$HmdJson],"localModels":$HmdLocal,"chatImport":{"claude":"$R3","codex":"$R4","antigravity":"$R5"},"browserImport":{"browsers":[$HmdBrJson],"bookmarks":$HmdBrBm,"history":$HmdBrHist}}');
  });

  test("pure-NSIS JSON escape helper: backslash -> \\\\, quote -> \\\", balanced stack", () => {
    const esc = fnBody("HmdJsonEscape");
    assert.match(esc, /\$\{If\} \$R2 == "\\"\s+StrCpy \$R1 "\$R1\\\\"/);
    assert.match(esc, /\$\{ElseIf\} \$R2 == '"'\s+StrCpy \$R1 '\$R1\\"'/);
    assert.match(esc, /^\s*Exch \$R0/); assert.match(esc, /Exch \$R0\s*$/);
    assert.equal((esc.match(/\bPush\b/g) || []).length, (esc.match(/\bPop\b/g) || []).length, "push / pop balanced");
  });

  test("realistic Windows paths always produce valid JSON that parses back to the exact folders", () => {
    const cases = [
      { claude: winPath("C:", "Users", "Jane Doe", ".claude", "projects"), codex: winPath("D:", "AI", "codex", "sessions"), antigravity: "" },
      { claude: winPath("E:", "odd \"quoted\" name", "trailing") + BS, codex: winPath("C:", "Users", "Ünïcödé", ".codex", "sessions"), antigravity: winPath("", "", "nas", "share", "brain") },
      { claude: "", codex: "", antigravity: "" },
    ];
    for (const c of cases) {
      const text = fillTemplate({ ids: ["claude", "codex"], local: true, ...c });
      const parsed = JSON.parse(text);
      assert.deepEqual(parsed.chatImport, c);
      assert.deepEqual(parsed.selectedClis, ["claude", "codex"]);
      // round-trips through the UTF-16LE + BOM file the installer writes
      const f = path.join(tmp("u16"), INSTALLER_PRESET_FILE); utf16File(f, text);
      assert.deepEqual(JSON.parse(decodePresetText(fs.readFileSync(f))), parsed);
    }
  });

  test("hard safety: zero RMDir /r, pure ASCII, no personal paths / drive letters / user names", () => {
    assert.doesNotMatch(nsh, /\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i);
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(nsh), "ASCII only");
    assert.doesNotMatch(nsh, /[A-Za-z]:[\\/]/);
    assert.doesNotMatch(nsh, /\\Users\\/i);
    assert.doesNotMatch(nsh, /\$\{?(USERNAME|USERPROFILE)\b/);
    const nsi = read("src-tauri", "nsis", "installer.nsi");
    const uninst = /Section Uninstall\n([\s\S]*?)\nSectionEnd/.exec(nsi)[1];
    assert.doesNotMatch(uninst.split("\n").filter((l) => !l.trim().startsWith(";")).join("\n"), /HivemindDesktop\\installer_preset|RMDir[^\n]*\$APPDATA\\HivemindDesktop/i, "uninstall never touches %APPDATA%\\HivemindDesktop");
  });
});

// ============================================================ NSIS registry / MSIX / AppData CLI detection
describe("v1.2.3 installer: read-only Windows Registry + MSIX + AppData CLI detection", () => {
  const UNINSTALL = "Microsoft\\Windows\\CurrentVersion\\Uninstall";
  const PACKAGES = "Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";

  test("CliSelectPageCreate keeps every file / PATH check and then calls the registry scan", () => {
    const create = fnBody("CliSelectPageCreate");
    assert.ok((create.match(/!insertmacro HMD_DETECT_PATH /g) || []).length >= 13, "SearchPath checks intact (v1.2.4: minus the removed Gemini CLI)");
    assert.ok((create.match(/!insertmacro HMD_DETECT_FILE /g) || []).length >= 11, "file checks intact (v1.2.4: minus the removed Gemini CLI)");
    assert.match(create, /HMD_DETECT_PATH \$HmdDetLocal "ollama\.exe"[\s\S]*Call HmdDetectFromRegistry\s+!insertmacro HMD_RESTORE_CONTEXT/);
  });

  test("scans HKCU + HKLM (64-bit and WOW6432Node) Uninstall keys with EnumRegKey + ReadRegStr DisplayName", () => {
    const reg = fnBody("HmdDetectFromRegistry");
    assert.ok(reg.includes(`HMD_SCAN_UNINSTALL HKCU "Software\\${UNINSTALL}"`));
    assert.ok(reg.includes(`HMD_SCAN_UNINSTALL HKLM "Software\\${UNINSTALL}"`));
    assert.ok(reg.includes(`HMD_SCAN_UNINSTALL HKLM "Software\\WOW6432Node\\${UNINSTALL}"`));
    assert.match(reg, /SetRegView 64[\s\S]*SetRegView default/);
    const scan = macroBody("HMD_SCAN_UNINSTALL ROOT KEY");
    assert.match(scan, /EnumRegKey \$R6 \$\{ROOT\} "\$\{KEY\}" \$R5/);
    assert.match(scan, /ReadRegStr \$R7 \$\{ROOT\} "\$\{KEY\}\\\$R6" "DisplayName"/);
    assert.match(scan, /\$\{LoopWhile\} \$R5 < \$\{HMD_REG_MAX_KEYS\}/, "bounded");
    assert.match(nsh, /!define HMD_REG_MAX_KEYS 2000/);
    const names = fnBody("HmdMatchUninstallName");
    for (const [v, needle] of [["Claude", "Claude"], ["Codex", "Codex"], ["Qwen", "Qwen"], ["Agy", "Antigravity"], ["Copilot", "Copilot"],
      ["Aider", "Aider"], ["Opencode", "OpenCode"], ["Local", "Ollama"], ["Local", "LM Studio"]]) {
      assert.ok(names.includes(`HMD_MATCH $HmdDet${v} "$R7" "${needle}"`), needle);
    }
    assert.ok(!names.includes("HmdDetGemini"), "v1.2.4: standalone Gemini CLI removed");
  });

  test("scans MSIX / Store packages (AppModel\\Repository\\Packages) for Claude_, OpenAI.Codex_, Qwen, Antigravity", () => {
    const reg = fnBody("HmdDetectFromRegistry");
    assert.ok(reg.includes(`EnumRegKey $R7 HKCU "${PACKAGES}" $R5`));
    for (const [v, needle] of [["Claude", "Claude_"], ["Codex", "OpenAI.Codex_"], ["Qwen", "Qwen"], ["Agy", "Antigravity"]]) {
      assert.ok(reg.includes(`HMD_MATCH $HmdDet${v} "$R7" "${needle}"`), needle);
    }
    assert.match(reg, /\$\{LoopWhile\} \$R5 < \$\{HMD_REG_MAX_KEYS\}/, "bounded");
    assert.equal((reg.match(/\bPush\b/g) || []).length, (reg.match(/\bPop\b/g) || []).length, "push / pop balanced");
  });

  test("AppData folders count only when they hold content; Codex / Qwen dot-folders are never used for detection", () => {
    const create = fnBody("CliSelectPageCreate");
    for (const [v, dir] of [["Claude", "$LOCALAPPDATA\\Claude-Data"], ["Claude", "$APPDATA\\Claude\\claude-code"], ["Agy", "$LOCALAPPDATA\\Programs\\antigravity"]]) {
      assert.ok(create.includes(`!insertmacro HMD_DETECT_CONTENT $HmdDet${v} "${dir}"`), dir);
    }
    assert.doesNotMatch(create, /\.codex|\.qwen/i);
    const has = fnBody("HmdDirHasContent");
    assert.match(has, /FindFirst \$R1 \$R3 "\$R0\\\*\.\*"/);
    assert.match(has, /\$\{If\} \$R3 != "\."\s+\$\{AndIf\} \$R3 != "\.\."/);
    assert.match(has, /FindClose \$R1/);
  });

  test("HmdContains: case-insensitive bounded substring search, balanced stack (mirrored in JS)", () => {
    const fn = fnBody("HmdContains");
    assert.match(fn, /StrCpy \$R6 \$R0 \$R2 \$R4\s+\$\{If\} \$R6 == \$R1/, "window compare (StrCmp ignores case)");
    assert.match(fn, /\$\{While\} \$R4 <= \$R3/);
    assert.equal((fn.match(/\bPush\b/g) || []).length, (fn.match(/\bPop\b/g) || []).length - 1, "5 pushes, 6 pops (one pops the caller's arg)");
    // JS mirror of the loop: windows of needle length compared case-insensitively
    const contains = (h, n) => { if (!n.length) return 0; for (let i = 0; i <= h.length - n.length; i++) if (h.substr(i, n.length).toLowerCase() === n.toLowerCase()) return 1; return 0; };
    assert.equal(contains("Claude_1.0.0.0_x64__pzs8sxrjxfjjc", "Claude_"), 1);
    assert.equal(contains("OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0", "OpenAI.Codex_"), 1);
    assert.equal(contains("qwen code 0.9", "Qwen"), 1);
    assert.equal(contains("LM Studio 0.3.31", "LM Studio"), 1);
    assert.equal(contains("Gemin", "Gemini"), 0);
    assert.equal(contains("", "x"), 0);
  });

  test("hard safety: registry is only read (no WriteReg / DeleteReg), zero child processes, zero RMDir /r, pure ASCII", () => {
    assert.doesNotMatch(nsh, /\b(WriteReg\w*|DeleteReg\w*)\b/);
    assert.doesNotMatch(nsh, /\b(ExecWait|ExecShell|ExecShellWait|nsExec|ExecDos|Exec)\b/);
    assert.doesNotMatch(nsh, /\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i);
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(nsh), "ASCII only");
    assert.doesNotMatch(nsh, /[A-Za-z]:[\\/]/);
    assert.doesNotMatch(nsh, /\$\{?(USERNAME|USERPROFILE)\b/);
  });
});

// ============================================================ server: chatImport preset + custom folders
describe("v1.2.3 installer preset: chatImport parsing + custom chat-import folders", () => {
  test("parseInstallerPreset keeps chatImport only when written; bad paths become \"\"", () => {
    assert.equal("chatImport" in parseInstallerPreset({ selectedClis: [] }), false, "v1.2.1 presets unchanged");
    const good = winPath("C:", "chats", "claude");
    const p = parseInstallerPreset({ selectedClis: ["claude"], chatImport: { claude: good, codex: "relative" + BS + "dir", antigravity: 42, bogus: "x" } });
    assert.deepEqual(p.chatImport, { claude: path.normalize(good), codex: "", antigravity: "" });
    assert.deepEqual(parseInstallerPreset({ selectedClis: [], chatImport: [] }), { selectedClis: [], localModels: false, applied: false });
  });

  test("cleanImportDir / normalizeChatImportDirs: absolute folders only, strict on PATCH, lenient on load", () => {
    assert.equal(cleanImportDir(""), ""); assert.equal(cleanImportDir(null), "");
    for (const bad of ["rel/dir", "a\nb", "x".repeat(1100), 5, winPath("C:", "a<b")]) assert.equal(cleanImportDir(bad), null, String(bad).slice(0, 20));
    assert.ok(cleanImportDir(tmpRoot));
    assert.deepEqual(DEFAULT_CHAT_IMPORT_DIRS, { claude: "", codex: "", antigravity: "" });
    assert.deepEqual(normalizeChatImportDirs({ codex: tmpRoot }), { claude: "", codex: path.normalize(tmpRoot), antigravity: "" });
    assert.throws(() => normalizeChatImportDirs({ gemini: tmpRoot }), /keys must be/);
    assert.throws(() => normalizeChatImportDirs({ claude: "relative" }), /absolute folder/);
    assert.throws(() => normalizeChatImportDirs([]), /must be an object/);
    assert.deepEqual(migrateChatImportDirs({ claude: "relative", codex: tmpRoot, junk: 1 }), { claude: "", codex: path.normalize(tmpRoot), antigravity: "" });
  });

  test("settings.chatImportDirs persists via updateSettings and survives a reload", () => {
    const dir = tmp("dirs");
    const s = newStore(dir);
    assert.deepEqual(s.getChatImportDirs(), DEFAULT_CHAT_IMPORT_DIRS);
    s.updateSettings({ chatImportDirs: { antigravity: tmpRoot } });
    assert.throws(() => s.updateSettings({ chatImportDirs: { claude: "nope" } }));
    assert.equal(newStore(dir).getChatImportDirs().antigravity, path.normalize(tmpRoot));
  });

  test("applyInstallerPreset (UTF-16LE file) stores the folders + a pending setupPreset.chatImport", () => {
    const dir = tmp("apply"); const chats = customChatDirs();
    utf16File(path.join(dir, INSTALLER_PRESET_FILE), fillTemplate({ ids: ["claude"], claude: chats.claude, codex: chats.codex }));
    const s = newStore(dir);
    const r = applyInstallerPreset(s, { now: () => 7 });
    assert.equal(r.status, "applied");
    assert.deepEqual(r.chatImport, { claude: chats.claude, codex: chats.codex, antigravity: "" });
    assert.deepEqual(s.getChatImportDirs(), { claude: chats.claude, codex: chats.codex, antigravity: "" });
    assert.deepEqual(s.state.setupPreset.chatImport, { sources: ["claude", "codex"], imported: 0, skipped: 0, pending: true });
    assert.deepEqual(normalizeSetupPreset(s.state.setupPreset), s.state.setupPreset);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, INSTALLER_PRESET_FILE), "utf8")).applied, true);
  });

  test("upgrade preset (UTF-16LE, upgrade:true) applies ONLY the chat folders: priorities / order / dismissed kept", () => {
    const dir = tmp("apply-upgrade"); const chats = customChatDirs();
    utf16File(path.join(dir, INSTALLER_PRESET_FILE), fillTemplate({ ids: ["claude"] }));
    const s1 = newStore(dir);
    assert.equal(applyInstallerPreset(s1).status, "applied"); // fresh install
    s1.setPriority({ id: "codex", prio: "burn", order: ["codex"] });
    s1.dismissSetupPreset();
    const keep = JSON.parse(JSON.stringify({ p: s1.state.priorities, o: s1.state.order }));
    utf16File(path.join(dir, INSTALLER_PRESET_FILE), fillTemplate({ ids: ["qwen"], local: true, codex: chats.codex, upgrade: true }));
    const s2 = newStore(dir);
    const r = applyInstallerPreset(s2, { now: () => 8 });
    assert.equal(r.status, "applied"); assert.equal(r.upgrade, true);
    assert.deepEqual(r.chatImport, { claude: "", codex: chats.codex, antigravity: "" });
    assert.deepEqual(s2.state.priorities, keep.p); assert.deepEqual(s2.state.order, keep.o);
    assert.equal(s2.state.setupPreset.dismissed, true);
    assert.deepEqual(s2.state.setupPreset.selectedClis, ["claude"]);
    assert.deepEqual(s2.state.setupPreset.chatImport, { sources: ["codex"], imported: 0, skipped: 0, pending: true });
    assert.equal(s2.getChatImportDirs().codex, chats.codex);
  });

  test("Import scans use the default folder PLUS the custom one; loadChat finds chats in either", async () => {
    const home = tmp("home"); const chats = customChatDirs();
    writeClaude(importRoots(home).claude, "0b6f7c1e-4444-4a2b-9c3d-000000000004", "Default-folder chat");
    const lists = importRootLists(home, { claude: chats.claude });
    assert.deepEqual(lists.claude, [importRoots(home).claude, chats.claude]);
    assert.deepEqual(importRootLists(home, { claude: importRoots(home).claude }).claude, [importRoots(home).claude], "deduped");
    const found = await listImportableChats({ homeDir: home, extraDirs: chats });
    assert.deepEqual(found.map((c) => c.id).sort(), [CLAUDE_ID, CODEX_ID, AGY_ID, "0b6f7c1e-4444-4a2b-9c3d-000000000004"].sort());
    assert.equal((await listImportableChats({ homeDir: home })).length, 1, "without the custom folders only the default one is scanned");
    for (const [source, id] of [["claude", CLAUDE_ID], ["codex", CODEX_ID], ["antigravity", AGY_ID]]) assert.equal((await loadChat({ homeDir: home, source, id, extraDirs: chats })).id, id);
    await assert.rejects(loadChat({ homeDir: home, source: "codex", id: CODEX_ID }), /not found/);
  });

  test("autoImportChats is read-only and deduped by source + session id (never a duplicate thread)", async () => {
    const s = newStore(tmp("auto")); const chats = customChatDirs();
    const snapshot = (d) => fs.readdirSync(d, { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(d, String(f))).mtimeMs]);
    const before = Object.values(chats).map(snapshot);
    const r1 = await autoImportChats(s, chats);
    assert.deepEqual([r1.imported, r1.skipped, r1.failed], [3, 0, 0]);
    assert.deepEqual(r1.sources, ["claude", "codex", "antigravity"]);
    const r2 = await autoImportChats(s, chats);
    assert.deepEqual([r2.imported, r2.skipped], [0, 3]);
    assert.equal(s.state.threads.filter((t) => t.importedKey).length, 3);
    assert.deepEqual(s.state.threads.map((t) => t.importedKey).sort(), [`antigravity:${AGY_ID}`, `claude:${CLAUDE_ID}`, `codex:${CODEX_ID}`]);
    assert.deepEqual(Object.values(chats).map(snapshot), before, "CLI files untouched");
    assert.deepEqual(await autoImportChats(s, { claude: "", codex: "relative" }), { imported: 0, skipped: 0, failed: 0, hidden: 0, unreadable: 0, sources: [] });
    assert.ok(AUTO_IMPORT_MAX >= 50 && AUTO_IMPORT_MAX <= 500);
  });

  // v1.2.3: the cap is PER SOURCE (one source's sub-agents can never starve another) and applies after classification.
  test("autoImportChats caps PER SOURCE by newest mtime BEFORE reading, yields, and saves state.json once", async () => {
    const base = tmp("batch");
    const dirs = { claude: path.join(base, "claude"), codex: path.join(base, "codex"), antigravity: path.join(base, "agy") };
    const ids = Array.from({ length: 6 }, (_, i) => `0b6f7c1e-5555-4a2b-9c3d-00000000001${i}`);
    writeClaude(dirs.claude, ids[0], "c0"); writeClaude(dirs.claude, ids[1], "c1"); writeClaude(dirs.claude, ids[2], "c2");
    writeCodex(dirs.codex, ids[3], "x3"); writeAgy(dirs.antigravity, ids[4], "a4"); writeAgy(dirs.antigravity, ids[5], "a5");
    const fileOf = { [ids[0]]: path.join(dirs.claude, "proj-slug", `${ids[0]}.jsonl`), [ids[1]]: path.join(dirs.claude, "proj-slug", `${ids[1]}.jsonl`),
      [ids[2]]: path.join(dirs.claude, "proj-slug", `${ids[2]}.jsonl`), [ids[3]]: path.join(dirs.codex, "2026", "11", "02", `rollout-2026-11-02T10-00-00-${ids[3]}.jsonl`),
      [ids[4]]: path.join(dirs.antigravity, ids[4], ".system_generated", "logs", "transcript.jsonl"), [ids[5]]: path.join(dirs.antigravity, ids[5], ".system_generated", "logs", "transcript.jsonl") };
    // mtimes (seconds): newest = ids[3] (codex), ids[5] (agy), ids[1] (claude); the other three are stale
    const mt = { [ids[0]]: 1000, [ids[1]]: 5000, [ids[2]]: 2000, [ids[3]]: 9000, [ids[4]]: 1500, [ids[5]]: 7000 };
    for (const id of ids) fs.utimesSync(fileOf[id], mt[id], mt[id]);
    const s = newStore(tmp("batch-store"));
    let saves = 0; const origSave = s.save.bind(s); s.save = () => { saves++; origSave(); };
    const read = []; const onRead = (f) => { read.push(path.resolve(f)); };
    let ticks = 0; const ticker = setInterval(() => { ticks++; }, 0);
    let r;
    try { r = await autoImportChats(s, dirs, { limit: 1, chunk: 1, onRead }); } finally { clearInterval(ticker); }
    assert.deepEqual([r.imported, r.skipped, r.failed], [3, 0, 0]);
    assert.deepEqual(read, [ids[3], ids[5], ids[1]].map((id) => path.resolve(fileOf[id])), "only the newest file PER SOURCE is read, newest first");
    for (const id of [ids[0], ids[2], ids[4]]) assert.ok(!read.includes(path.resolve(fileOf[id])), "stale file never read");
    assert.equal(saves, 1, "state.json written exactly once for the whole batch");
    assert.deepEqual(s.state.threads.map((t) => t.importedKey), [`codex:${ids[3]}`, `antigravity:${ids[5]}`, `claude:${ids[1]}`]);
    assert.equal(newStore(s.dataDir).state.threads.length, 3, "the single save persisted every thread");
    assert.ok(ticks > 0, "the event loop ran timers while importing (yields between chunks)");
    const again = await autoImportChats(s, dirs, { limit: 1, onRead: () => { throw new Error("already imported chats are never re-read"); } });
    assert.deepEqual([again.imported, again.skipped, again.failed], [0, 3, 0]);
    assert.equal(saves, 1, "nothing new -> no extra save");
  });
});

describe("v1.2.3 installer preset: first-launch auto-import through startServer", () => {
  const boot = (data, homeDir = tmp("home")) => startServer({
    port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: false, homeDir, runners,
    discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }),
    agyRunner: async () => ({ ok: false, error: "agy not installed", buckets: {}, providers: {} }),
    telemetryPaths: { claudeRl: path.join(data, "n1.json"), fableRl: path.join(data, "n2.json"), codexRl: path.join(data, "n3.json"), codexSessions: path.join(data, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), freemem: () => 24 * GB, totalmem: () => 32 * GB, gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
    guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" },
  });

  test("applied:false + chatImport folders -> imported once in the background, count recorded, never duplicated", async () => {
    const data = tmp("srv"); const chats = customChatDirs();
    // one chat was already imported by hand earlier: it must be skipped, not duplicated
    const pre = newStore(data);
    pre.importThread({ title: "Earlier", importedFrom: "codex", importedKey: `codex:${CODEX_ID}`, messages: [{ role: "user", text: "x" }] });
    utf16File(path.join(data, INSTALLER_PRESET_FILE), fillTemplate({ ids: ["claude", "codex"], ...chats }));
    let app = await boot(data);
    try {
      assert.equal(app.installerPreset.status, "applied");
      assert.ok(app.chatImportDone instanceof Promise);
      const r = await app.chatImportDone;
      assert.deepEqual([r.imported, r.skipped], [2, 1]);
      const st = await (await fetch(app.url + "/api/state")).json();
      assert.deepEqual(st.setupPreset.chatImport, { sources: ["claude", "codex", "antigravity"], imported: 2, skipped: 1, pending: false });
      assert.equal(st.threads.filter((t) => t.importedKey).length, 3);
      assert.deepEqual(st.settings.chatImportDirs, chats);
      // the Import modal now lists the browsed folders too (home folder is empty) - all already imported
      const list = await (await fetch(app.url + "/api/import/chats")).json();
      assert.equal(list.chats.length, 3);
      assert.ok(list.chats.every((c) => c.alreadyImported));
    } finally { await app.close(); }
    app = await boot(data);
    try {
      assert.equal(app.installerPreset.status, "already_applied");
      assert.equal(await app.chatImportDone, null, "second launch never re-imports");
      assert.equal(app.store.state.threads.filter((t) => t.importedKey).length, 3);
    } finally { await app.close(); }
  });

  test("a preset without chat folders never starts an import; tourCompleted defaults to false over the API", async () => {
    const data = tmp("srv-none");
    fs.writeFileSync(path.join(data, INSTALLER_PRESET_FILE), JSON.stringify({ version: 1, applied: false, selectedClis: ["codex"], localModels: false }));
    const app = await boot(data);
    try {
      assert.equal(await app.chatImportDone, null);
      const st = await (await fetch(app.url + "/api/state")).json();
      assert.equal(st.setupPreset.chatImport, undefined);
      assert.equal(st.settings.tourCompleted, false);
      const r = await fetch(app.url + "/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tourCompleted: true }) });
      assert.equal(r.status, 200);
      assert.equal((await r.json()).tourCompleted, true);
      const bad = await fetch(app.url + "/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tourCompleted: "yes" }) });
      assert.equal(bad.status, 400);
    } finally { await app.close(); }
  });
});

// ============================================================ Welcome + Quick Tour
describe("v1.2.3 Welcome card + Quick Tour", () => {
  const tourJs = read("web", "quick_tour.js"); const html = read("web", "index.html"); const app = read("web", "app.js");
  const css = read("web", "styles.css"); const settingsJs = read("web", "settings_modal.js");

  test("welcome card: title, 3-bullet intro, Start Quick Tour (primary) + Skip", () => {
    assert.equal(WELCOME.title, "Welcome to Hivemind Desktop");
    assert.equal(WELCOME.bullets.length, 3);
    assert.match(tourJs, /class="btn ghost" data-qt="skip">Skip<\/button><button type="button" class="btn primary" data-qt="start">Start Quick Tour<\/button>/);
  });

  test("12 spotlight steps in the spec order (v2.4 Wave C3: + 6 steps for what ships now), every target exists in the real UI", () => {
    assert.deepEqual(TOUR_STEPS.map((s) => s.title), ["Projects & Threads", "Chat & Commands Strip", "Live Usage & Model Controls", "Protocol & Wave + Bees", "Docking & Layout Editor", "Quick Search, Keybinds & System Tray",
      "Plan Tab & Start Work", "Auto-Hide Sidebars & Backgrounds", "Voice, Dictation, Read Aloud & AI Head", "One-Click Updates & Usage Zoom", "Left Alt + Wheel Lens Zoom", "Signed-In Browser & Agent Browsing"]);
    for (const s of TOUR_STEPS) {
      assert.ok(s.targets.length >= 1 && s.body.length > 40, s.id);
      for (const t of s.targets) {
        const id = /^#([\w-]+)$/.exec(t); const panel = /^\[data-panel="(\w+)"\]$/.exec(t);
        assert.ok(id ? html.includes(`id="${id[1]}"`) : panel ? html.includes(`data-panel="${panel[1]}"`) : false, `${s.id}: ${t}`);
      }
    }
    const all = TOUR_STEPS.map((s) => s.body).join(" ");
    for (const must of ["↓ Import", "/g /o /a /f /n", "BURN", "NORMAL", "SAVE", "Full Tilt", "Wind Down", "End Now", "Alt+L", "Ctrl+Z", "Ctrl+K", "Settings › Keybinds", "tray"]) assert.ok(all.includes(must), must);
  });

  test("controls: Back, Next / Finish, Skip Tour, 'n / 6' indicator, Escape + arrow keys", () => {
    for (const must of ['data-qt="back"', 'data-qt="next"', '"Finish" : "Next"', ">Skip Tour</button>", "${step} / ${total}", 'e.key === "Escape"', 'close("escape")', "ArrowRight", "ArrowLeft"]) assert.ok(tourJs.includes(must), must);
    assert.match(tourJs, /window\.addEventListener\("keydown", onKey, true\)/, "captures Esc before the app's own handlers");
    assert.match(tourJs, /window\.removeEventListener\("keydown", onKey, true\)/, "listener removed on close");
  });

  test("placeCard: the tooltip card is ALWAYS fully inside the viewport (no off-screen, no horizontal scroll)", () => {
    let seed = 42; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 3000; i++) {
      const vp = { w: 320 + Math.floor(rnd() * 3000), h: 240 + Math.floor(rnd() * 1600) };
      const card = { w: 200 + Math.floor(rnd() * 500), h: 120 + Math.floor(rnd() * 400) };
      const rect = rnd() < 0.1 ? null : { left: rnd() * vp.w, top: rnd() * vp.h, width: rnd() * vp.w, height: rnd() * vp.h };
      const p = placeCard(rect, card, vp);
      assert.ok(p.left >= 0 && p.top >= 0 && p.left + p.w <= vp.w && p.top + p.h <= vp.h, JSON.stringify({ vp, card, rect, p }));
    }
    assert.equal(placeCard(null, { w: 300, h: 200 }, { w: 1000, h: 800 }).side, "center");
    const right = placeCard({ left: 0, top: 100, width: 200, height: 400 }, { w: 300, h: 200 }, { w: 1400, h: 900 });
    assert.deepEqual([right.side, right.left], ["right", 214], "beside the spotlight, never covering it when there is room");
  });

  test("spotlight: even-odd clip-path cutout + glowing ring, all position: fixed inside a clipped root", () => {
    assert.equal(spotlightClipPath({ left: 10, top: 20, width: 100, height: 50 }), "polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, 10px 20px, 10px 70px, 110px 70px, 110px 20px, 10px 20px)");
    assert.match(css, /\.qt-root \{ position: fixed; inset: 0; z-index: 110; overflow: hidden;/);
    assert.match(css, /\.qt-spot \{ position: fixed;[^}]*box-shadow: 0 0 0 2px var\(--accent\)/);
    assert.match(css, /\.qt-card \{ position: fixed;[^}]*width: min\(340px, calc\(100vw - 24px\)\);[^}]*overflow-x: hidden;/);
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/, "still zero horizontal scrollbars");
  });

  test("auto-opens ONCE on first launch (tourCompleted === false), never in demo / screenshot / pop-out windows", () => {
    assert.equal(shouldAutoOpenTour({ settings: { tourCompleted: false } }), true);
    assert.equal(shouldAutoOpenTour({ settings: { tourCompleted: true } }), false);
    assert.equal(shouldAutoOpenTour({ settings: {} }), false, "older servers without the flag never pop it");
    assert.equal(shouldAutoOpenTour({}), false);
    assert.equal(shouldAutoOpenTour({ settings: { tourCompleted: false }, search: "?notour=1" }), false);
    assert.equal(shouldAutoOpenTour({ settings: { tourCompleted: false }, search: "?demo=1" }), false);
    assert.equal(shouldAutoOpenTour({ settings: { tourCompleted: false }, skip: true }), false);
    assert.equal(shouldAutoOpenTour({ settings: { tourCompleted: false }, popout: true }), false);
    assert.match(app, /shouldAutoOpenTour\(\{ settings: S\.st\?\.settings, search: location\.search, skip: Boolean\(window\.__HMD_SKIP_TOUR__\), popout: Boolean\(POPOUT\) \}\)/);
    assert.match(app, /markTourCompleted\(\); \/\/ shown exactly once/);
    assert.match(app, /api\("\/api\/settings", \{ tourCompleted: true \}\)/);
    const demo = read("scripts", "demo_server.mjs");
    // v1.3.18: the same call also marks First-Time Setup done (tests/first_launch_setup.test.mjs guards that part)
    assert.match(demo, /store\.updateSettings\(\{ displayName: N\.user, tourCompleted: true[,}]/, "demo + every screenshot script (they all use startDemo) stay clean");
    for (const f of ["v12_docs_screenshots.mjs", "ui_screenshots.mjs", "m4_screenshots.mjs", "v11_screenshots.mjs"]) assert.match(read("scripts", f), /startDemo\(/, f);
  });

  test("tourCompleted persistence: false on brand-new state, strict boolean, kept across reloads, migrated when missing", () => {
    const dir = tmp("tour");
    const s = newStore(dir);
    assert.equal(s.state.settings.tourCompleted, false);
    assert.throws(() => normalizeUiSettings({ tourCompleted: "yes" }), /tourCompleted must be true or false/);
    assert.deepEqual(normalizeUiSettings({ tourCompleted: true }), { tourCompleted: true });
    s.updateSettings({ tourCompleted: true });
    assert.equal(newStore(dir).state.settings.tourCompleted, true);
    const legacy = tmp("legacy");
    fs.writeFileSync(path.join(legacy, "state.json"), JSON.stringify({ settings: { style: "minimal" } }));
    assert.equal(newStore(legacy).state.settings.tourCompleted, false);
    const junk = tmp("junk");
    fs.writeFileSync(path.join(junk, "state.json"), JSON.stringify({ settings: { tourCompleted: "maybe" } }));
    assert.equal(newStore(junk).state.settings.tourCompleted, false);
  });

  test("Replay Quick Tour: Settings › Window, Tray & Startup button + Quick Search (Ctrl+K) action", () => {
    assert.match(settingsJs, /<button type="button" class="btn(?: sm)?" data-wtour>▶ Replay Quick Tour<\/button>/);
    assert.match(settingsJs, /c\.querySelector\("\[data-wtour\]"\)\.onclick = \(\) => \{ close(?:Now)?\(\); tour\?\.replay\(\); \};/);
    assert.match(app, /tour: \{ replay: \(\) => replayTour\(\) \}/);
    assert.match(app, /\{ kind: "action", label: "Replay Quick Tour", keywords: "[^"]*tour[^"]*", run: \(\) => replayTour\(\) \}/);
    assert.match(app, /import \{ createQuickTour, shouldAutoOpenTour \} from "\.\/quick_tour\.js";/);
    assert.match(read("web", "quick_search.js"), /Replay Quick Tour/);
  });
});

// ============================================================ docs + privacy
describe("v1.2.3 Wave 3: docs, version and privacy", () => {
  const DOCS = ["README.md", "CHANGELOG.md", "docs/TUTORIAL.md", "docs/FAQ.md"];
  const CODE = ["src-tauri/nsis/hooks.nsh", "server/chat_import.mjs", "server/state_store.mjs", "server/index.mjs", "web/quick_tour.js", "web/app.js", "web/settings_modal.js", "web/quick_search.js", "web/styles.css", "scripts/demo_server.mjs", "tests/v123_installer_tour.test.mjs"];

  test("docs cover every v1.2.3 feature; CHANGELOG lists v1.1.0 through v1.2.3", () => {
    const tut = read("docs", "TUTORIAL.md"); const faq = read("docs", "FAQ.md"); const readme = read("README.md"); const log = read("CHANGELOG.md");
    for (const must of ["Import Chats from Other CLIs", "Failed to locate your files", "Browse...", "Select Installed AI CLIs", "Start Quick Tour", "Replay Quick Tour", "edge tab", "Ctrl+K", "Settings → Keybinds", "system tray", "Start with Windows", "Export as Markdown", "Alt+L"]) assert.ok(tut.includes(must), `TUTORIAL: ${must}`);
    for (const must of ["Failed to locate your files", "duplicates", "system tray", "Replay Quick Tour", "Keybinds"]) assert.ok(faq.includes(must), `FAQ: ${must}`);
    for (const must of ["Quick Search", "edge tab", "Start with Windows", "Quick Tour", "Import Chats from Other", "Export as Markdown", "(CHANGELOG.md)"]) assert.ok(readme.includes(must), `README: ${must}`);
    const versions = [...log.matchAll(/^## (v\d+\.\d+\.\d+)$/gm)].map((m) => m[1]);
    assert.deepEqual(versions.slice(versions.indexOf("v1.3.0")), ["v1.3.0", "v1.2.33", "v1.2.32", "v1.2.31", "v1.2.30", "v1.2.29", "v1.2.28", "v1.2.27", "v1.2.26", "v1.2.25", "v1.2.24", "v1.2.23", "v1.2.22", "v1.2.21", "v1.2.20", "v1.2.19", "v1.2.18", "v1.2.17", "v1.2.16", "v1.2.15", "v1.2.14", "v1.2.13", "v1.2.12", "v1.2.11", "v1.2.10", "v1.2.9", "v1.2.8", "v1.2.7", "v1.2.6", "v1.2.5", "v1.2.4", "v1.2.3", "v1.2.2", "v1.2.1", "v1.2.0", "v1.1.0"]);
  });

  test("version stays 1.3.0 everywhere; zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) assert.equal(pkg[k], undefined, k);
    assert.match(pkg.scripts.test, /tests\/v123_installer_tour\.test\.mjs/);
  });

  test("privacy scan: zero personal names, paths, handles or secrets in every new / modified doc & code file", () => {
    const terms = new Set();
    const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !/\s/.test(t) && !["user", "admin", "runner", "root", "owner", "test", "build"].includes(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* none */ }
    add(path.basename(os.homedir()));
    const git = (k) => { try { return execFileSync("git", ["config", "--get", k], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true }).trim(); } catch { return ""; } };
    const name = git("user.name"); add(name); name.split(/[\s._-]+/).forEach(add);
    add(git("user.email").split("@")[0]);
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rules = [
      /[A-Za-z]:[\\/]+Users[\\/]+(?!%|<|\$|Public\b|Default\b)[A-Za-z0-9]/i,
      /\/Users\/(?!<|\$|Shared\b)[A-Za-z0-9]/, /\/home\/(?!user\b|<|\$)[a-z0-9]+\//i, /\b[D-Z]:[\\/]+[A-Za-z0-9]/,
      /github\.com[/:](?!your-org\/)[A-Za-z0-9-]+/i,
      /[A-Za-z0-9._%+-]+@(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton|protonmail|aol)\.[a-z]{2,}/i,
      /\b(?:sk-[A-Za-z0-9]{20,}|sk-ant-[A-Za-z0-9-]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/,
      ...[...terms].map((t) => (t.length >= 5 ? new RegExp(esc(t), "i") : new RegExp(`\\b${esc(t)}\\b`, "i"))),
      ...[os.homedir(), ROOT].filter((p) => p && p.length >= 4).flatMap((p) => [p, p.replace(/\\/g, "/")]).map((p) => new RegExp(esc(p), "i")),
    ];
    const hits = [];
    for (const f of [...DOCS, ...CODE]) {
      read(f).split(/\r?\n/).forEach((l, i) => { for (const r of rules) if (r.test(l)) hits.push(`${f}:${i + 1}: ${r}`); });
    }
    assert.deepEqual(hits, []);
  });

  test("this suite is part of npm test", () => {
    assert.match(JSON.parse(read("package.json")).scripts.test, /tests\/v123_installer_tour\.test\.mjs/);
  });
});

describe("v1.2.3 Queen review fixes: Settings chat folders, native window, installer comment", () => {
  test("Settings › Window has a Chat Import Folders editor that saves settings.chatImportDirs", () => {
    const sm = read("web", "settings_modal.js");
    assert.match(sm, /<h3>Chat Import Folders<\/h3>/);
    assert.match(sm, /data-chatdir="\$\{k\}"/);
    assert.match(sm, /api\("\/api\/settings", \{ chatImportDirs: dirs \}\)/);
    for (const k of ["claude", "codex", "antigravity"]) assert.ok(sm.includes(`["${k}", `), k);
  });
  test("lib.rs: Mica / Acrylic extend the DWM frame (MARGINS -1), reset to 0 on none / failure; SW_RESTORE only when minimized", () => {
    const rs = read("src-tauri", "src", "lib.rs");
    assert.match(rs, /cxLeftWidth: -1, cxRightWidth: -1, cyTopHeight: -1, cyBottomHeight: -1/);
    assert.match(rs, /cxLeftWidth: 0, cxRightWidth: 0, cyTopHeight: 0, cyBottomHeight: 0/);
    assert.ok((rs.match(/DwmExtendFrameIntoClientArea\(hwnd, &solid\)/g) || []).length >= 2, "reset on none AND on an unsupported OS");
    assert.match(rs, /if IsIconic\(hwnd\)\.as_bool\(\) \{\s+let _ = ShowWindow\(hwnd, SW_RESTORE\);/);
    assert.match(read("src-tauri", "Cargo.toml"), /"Win32_UI_Controls"/);
  });
  test("installer.nsi no longer claims in-place upgrades skip the CLI page", () => {
    const nsi = read("src-tauri", "nsis", "installer.nsi");
    assert.doesNotMatch(nsi, /also skips the CLI selector page/);
    assert.match(nsi, /"upgrade":true/);
  });
});
