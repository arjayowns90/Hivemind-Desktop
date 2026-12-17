// v1.2.4 polish: original signature CLI badges + optional local custom chat icons (validated client + server side).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_ICON_KEYS, CLI_ICON_COLORS, cliIconKey, cliIconSvg, cliBadgeHtml, validateCliIconDataUrl, isCliIconDataUrl, startsWithSvgRoot as webStartsWithSvgRoot } from "../web/cli_icons.js";
import { DEFAULT_APPEARANCE as WEB_APPEARANCE, withDefaults } from "../web/customizer.js";
import { DEFAULT_APPEARANCE, CLI_ICON_KEYS as SERVER_CLI_ICON_KEYS, normalizeAppearance, migrateAppearance, validateCliIcon, startsWithSvgRoot } from "../server/appearance.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");

describe("v1.2.4 CLI icons", () => {
  const PNG_1PX = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360f8cf000000030101006be2c8b90000000049454e44ae426082", "hex");
  const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  const SVG = Buffer.from('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="4" fill="#f00"/></svg>\n');
  const url = (mime, buf) => `data:${mime};base64,${buf.toString("base64")}`;
  const expectedColor = { antigravity: ["#a855f7", "#3b82f6"], claude: ["#f59e0b"], codex: ["#10b981"], qwen: ["#06b6d4"], copilot: ["#6366f1"], local: ["#10b981"] };

  test("cliIconKey maps sources + provider ids to icon keys", () => {
    const cases = { antigravity: "antigravity", gclaude: "antigravity", gemini: "antigravity", claude: "claude", fable: "claude", codex: "codex", qwen: "qwen", copilot: "copilot", ollama: "local", lmstudio: "local", local: "local", "local:llama3": "local", "": "neutral", unknown: "neutral", CLAUDE: "claude" };
    for (const [id, key] of Object.entries(cases)) assert.equal(cliIconKey(id), key, id);
    assert.equal(cliIconKey(null), "neutral");
    assert.deepEqual([...CLI_ICON_KEYS], [...SERVER_CLI_ICON_KEYS], "web + server key lists identical");
  });

  test("each CLI key returns an inline SVG with its signature color", () => {
    for (const k of CLI_ICON_KEYS) {
      const svg = cliIconSvg(k);
      assert.match(svg, /^<svg [^>]*viewBox="0 0 24 24"[^>]*>[\s\S]*<\/svg>$/, k);
      assert.ok(svg.includes(`data-cli="${k}"`), k);
      for (const c of expectedColor[k]) assert.ok(svg.toLowerCase().includes(c), `${k} contains ${c}`);
      assert.equal(CLI_ICON_COLORS[k], expectedColor[k][0]);
    }
    assert.ok(cliIconSvg("nope").includes('data-cli="neutral"'), "unknown key -> neutral fallback");
    assert.ok(cliIconSvg("neutral").includes("#6b7280"));
  });

  test("built-in icons are self-contained: no external hrefs, images, scripts or handlers", () => {
    for (const k of [...CLI_ICON_KEYS, "neutral"]) {
      const svg = cliIconSvg(k, { title: "<x>" });
      assert.doesNotMatch(svg, /href|<image|<img|<script|\son\w+=|https?:|data:|<foreignObject|<use\b/i, k);
      assert.ok(svg.includes("&lt;x&gt;"), "title escaped");
    }
  });

  test("gradient ids are unique per render (no collisions between inline SVGs)", () => {
    const ids = [1, 2, 3].map(() => /<linearGradient id="([^"]+)"/.exec(cliIconSvg("antigravity"))[1]);
    assert.equal(new Set(ids).size, 3);
    const a = cliIconSvg("antigravity"); const id = /id="([^"]+)"/.exec(a)[1];
    assert.ok(a.includes(`url(#${id})`));
  });

  test("no logo image files were added to the repo for the badges", () => {
    const src = read("web", "cli_icons.js");
    assert.doesNotMatch(src, /\.(png|jpe?g|webp|gif|ico)["']/i, "no image file references");
    assert.doesNotMatch(src, /\bimport\b[^;]*from\s+["'][^"']*api\.js/, "pure module (no DOM-bound imports)");
  });

  test("appearance defaults: cliIcons = {} on web + server", () => {
    assert.deepEqual({ ...DEFAULT_APPEARANCE.cliIcons }, {});
    assert.deepEqual({ ...WEB_APPEARANCE.cliIcons }, {});
    assert.deepEqual(withDefaults({ cliIcons: { claude: "x" } }).cliIcons, { claude: "x" });
    assert.deepEqual(migrateAppearance(null).cliIcons, {});
  });

  test("normalize accepts a valid small PNG / JPEG / SVG data URL; null / '' resets", () => {
    const png = url("image/png", PNG_1PX), svg = url("image/svg+xml", SVG), jpg = url("image/jpeg", JPEG_HEAD);
    const a = normalizeAppearance({ cliIcons: { claude: png, codex: svg, qwen: jpg } });
    assert.deepEqual(a.cliIcons, { claude: png, codex: svg, qwen: jpg });
    const b = normalizeAppearance({ cliIcons: { claude: png, codex: null, qwen: "" } }, a);
    assert.deepEqual(b.cliIcons, { claude: png }, "full replacement; null / empty = back to built-in badge");
    assert.deepEqual(normalizeAppearance({ cliIcons: {} }, a).cliIcons, {});
    assert.deepEqual(normalizeAppearance({ font: "mono" }, a).cliIcons, a.cliIcons, "other patches keep the icons");
    for (const u of [png, svg, jpg]) assert.equal(validateCliIconDataUrl(u), null);
  });

  test("normalize rejects oversized (> 128 KB), wrong MIME, bad magic bytes, unknown keys and javascript: urls", () => {
    const big = Buffer.concat([PNG_1PX, Buffer.alloc(128 * 1024)]);
    const bad = {
      oversized: { claude: url("image/png", big) },
      gif: { claude: url("image/gif", Buffer.from("GIF89a......")) },
      html: { claude: url("text/html", Buffer.from("<b>x</b>")) },
      magic: { claude: url("image/png", JPEG_HEAD) },
      webpMagic: { claude: url("image/webp", PNG_1PX) },
      notSvg: { claude: url("image/svg+xml", Buffer.from("<html><body>hi</body></html>")) },
      svgScript: { claude: url("image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')) },
      unknownKey: { gemini_cli: url("image/png", PNG_1PX) },
      unknownKeyReset: { nope: null },
      js: { claude: "javascript:alert(1)" },
      http: { claude: "https://example.com/x.png" },
      notBase64: { claude: "data:image/png,rawdata" },
      number: { claude: 42 },
      notObject: "claude",
    };
    for (const [name, cliIcons] of Object.entries(bad)) assert.throws(() => normalizeAppearance({ cliIcons }), /cliIcons/, name);
    for (const name of ["oversized", "gif", "html", "magic", "webpMagic", "notSvg", "svgScript", "js", "http", "notBase64"]) {
      assert.notEqual(validateCliIconDataUrl(bad[name].claude), null, `client rejects ${name}`);
      if (!["magic", "webpMagic", "notSvg", "svgScript"].includes(name)) assert.equal(isCliIconDataUrl(bad[name].claude), false, `render-time shape check rejects ${name}`);
    }
    assert.throws(() => validateCliIcon("claude", url("image/png", Buffer.alloc(0))), /cliIcons/);
  });

  test("SVG prolog scan is linear: 100 comments + no <svg> rejects in < 50 ms on server + web (no ReDoS)", () => {
    const evil = "<!-- --> ".repeat(100) + "x</svg>";
    const url = `data:image/svg+xml;base64,${Buffer.from(evil).toString("base64")}`;
    const t0 = performance.now();
    assert.throws(() => validateCliIcon("claude", url), /not an SVG image/);
    assert.ok(validateCliIconDataUrl(url));
    assert.equal(startsWithSvgRoot(evil), false);
    assert.equal(webStartsWithSvgRoot(evil), false);
    const ms = performance.now() - t0;
    assert.ok(ms < 50, `rejected in ${ms.toFixed(1)} ms`);
    const big = "<!-- a -->\n".repeat(5000) + "x</svg>";
    const t1 = performance.now();
    assert.equal(startsWithSvgRoot(big), false); assert.equal(webStartsWithSvgRoot(big), false);
    assert.ok(performance.now() - t1 < 50);
  });

  test("SVG prolog scan accepts real prologs and requires <svg + whitespace / > / /", () => {
    for (const f of [startsWithSvgRoot, webStartsWithSvgRoot]) {
      assert.equal(f('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), true);
      assert.equal(f("  \r\n<SVG>"), true);
      assert.equal(f("<svg/>"), true);
      assert.equal(f('<?xml version="1.0"?>\n<!-- c -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd">\n<!-- d --><svg viewBox="0 0 1 1"/>'), true);
      assert.equal(f("<svgx>"), false);
      assert.equal(f("<!-- never closed <svg>"), false);
      assert.equal(f("<?xml <svg>"), false);
      assert.equal(f("<html><svg>"), false);
      assert.equal(f(""), false);
    }
  });

  test("Antigravity badge is an original orbit-hex mark (no 4-point spark)", () => {
    const svg = cliIconSvg("antigravity");
    assert.match(svg, /<polygon points="8\.6,12 10\.3,9\.05/);
    assert.match(svg, /<ellipse /);
    assert.doesNotMatch(svg, /M12 5\.2 13\.5 10\.5/);
  });

  test("migrate drops bad icons individually and keeps the valid ones", () => {
    const png = url("image/png", PNG_1PX);
    const m = migrateAppearance({ font: "mono", cliIcons: { claude: png, codex: "javascript:alert(1)", qwen: url("image/png", JPEG_HEAD), bogus: png } });
    assert.deepEqual(m.cliIcons, { claude: png });
    assert.equal(m.font, "mono");
    assert.deepEqual(migrateAppearance({ cliIcons: "nope" }).cliIcons, {});
  });

  test("custom icons render ONLY as <img src=\"data:...\"> with an escaped src (never inline SVG markup)", () => {
    const svgUrl = url("image/svg+xml", SVG);
    const html = cliBadgeHtml("codex", { codex: svgUrl }, { title: 'a"b' });
    assert.match(html, /^<img class="cli-img" src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"/);
    assert.ok(!html.includes("<svg"), "the SVG text is never inlined");
    assert.ok(html.includes('alt="a&quot;b"'));
    assert.ok(cliBadgeHtml("codex", { codex: 'data:image/png;base64,AA" onerror="x' }).startsWith("<svg"), "malformed value falls back to the built-in badge");
    assert.ok(cliBadgeHtml("neutral", { neutral: svgUrl }).startsWith("<svg"), "only known keys take a custom icon");
    assert.ok(cliBadgeHtml("claude", null).startsWith("<svg"));
    const src = read("web", "cli_icons.js");
    assert.match(src, /<img class="cli-img" src="\$\{escAttr\(url\)\}"/);
    const app = read("web", "app.js");
    assert.match(app, /<div class="avatar cli" data-cli="\$\{esc\(cliIconKey\(src\)\)\}">\$\{cliBadgeHtml\(cliIconKey\(src\), appearance\.cliIcons/);
    assert.ok(!app.includes('<div class="avatar sys">↓</div>'), "generic imported avatar replaced");
    assert.match(app, /class="cli-badge" data-cli="\$\{esc\(cliIconKey\(origin\)\)\}"/, "thread group header badge");
    const settings = read("web", "settings_modal.js");
    assert.ok(settings.includes("Custom Chat Icons") && settings.includes("data-clireset") && settings.includes("validateCliIconDataUrl(dataUrl)"));
    assert.doesNotMatch(settings + app, /innerHTML\s*=\s*[^;]*cliIcons\[/, "never innerHTML a stored icon value");
  });

  test("styles: circular avatar, img cover, still zero horizontal scrollbars", () => {
    const css = read("web", "styles.css");
    assert.match(css, /\.avatar\.cli \{[^}]*overflow: hidden/);
    assert.match(css, /\.cli-img \{[^}]*object-fit: cover/);
    assert.match(css, /\.cli-badge \{[^}]*border-radius: 50%/);
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/);
  });
});

// ============================================================ v1.2.4: standalone Gemini CLI removed (Neon / agy kept)
import { PROVIDER_CATALOG, DEFAULT_ORDER, KNOWN_CLIS } from "../server/discovery.mjs";
import { StateStore, PRESET_CLI_KEYS, PRESET_PROVIDER_MAP, REMOVED_PROVIDER_IDS, stripRemovedProviders, normalizeSetupPreset } from "../server/state_store.mjs";
import { ZERO_FLASH_ENV, withZeroFlashEnv, execHidden, spawnHidden, wrapWithExecHelper } from "../server/subprocess.mjs";
import { projectNameFromFolder } from "../web/render_utils.js";
import os from "node:os";

const walkFiles = (dir, exts, out = []) => {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(rel, exts, out); else if (exts.some((x) => e.name.endsWith(x))) out.push(rel);
  }
  return out;
};

describe("v1.2.4 zero gemini_cli", () => {
  test("no gemini_cli / \"Gemini CLI\" seat anywhere in server, web, installer or docs (only the migration list)", () => {
    const files = [...walkFiles("server", [".mjs"]), ...walkFiles("web", [".js", ".html", ".css"]), "src-tauri/nsis/hooks.nsh", "README.md", "docs/TUTORIAL.md", "docs/FAQ.md", "scripts/demo_server.mjs"];
    for (const rel of files) {
      const text = read(rel).replace(/\/\*\*?[^]*?\*\/|\/\/[^\n]*/g, ""); // comments may mention the removal
      const hits = (text.match(/gemini_cli|Gemini CLI|GemCLI|HmdCbGemini|HmdDetGemini/g) || []).length;
      const allowed = rel.replace(/\\/g, "/") === "server/state_store.mjs" ? 1 : 0; // REMOVED_PROVIDER_IDS = ["gemini_cli"]
      assert.equal(hits, allowed, rel);
    }
  });

  test("Google Gemini / Neon (agy) seat stays 100% intact", () => {
    assert.equal(PROVIDER_CATALOG.gemini.cli, "agy");
    assert.equal(PROVIDER_CATALOG.gemini.runner, "agy");
    assert.equal(PROVIDER_CATALOG.gemini_cli, undefined);
    assert.ok(DEFAULT_ORDER.includes("gemini") && !DEFAULT_ORDER.includes("gemini_cli"));
    assert.ok(!KNOWN_CLIS.includes("gemini") && KNOWN_CLIS.includes("agy"));
    assert.ok(!PRESET_CLI_KEYS.includes("gemini"));
    assert.deepEqual(PRESET_PROVIDER_MAP.agy, ["gclaude", "gemini"]);
    assert.match(read("web", "commands_strip.js"), /\["\/n", "Neon", "gemini"/);
  });

  test("installer: no Gemini CLI checkbox / detection / JSON id; still pure ASCII, no RMDir /r", () => {
    const nsh = read("src-tauri", "nsis", "hooks.nsh");
    assert.doesNotMatch(nsh, /HMD_APPEND_CLI \$\w+ "gemini"/);
    assert.doesNotMatch(nsh, /gemini\.(cmd|exe)/i);
    assert.match(nsh, /\$PROFILE\\\.gemini\\antigravity\\brain/, "Antigravity chat import untouched");
    assert.ok(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(nsh), "ASCII only");
    assert.doesNotMatch(nsh, /RMDir\s+\/r/i);
  });

  test("stale state.json: gemini_cli stripped from order / priorities / enabled, \"gemini\" from setupPreset.selectedClis", () => {
    assert.deepEqual([...REMOVED_PROVIDER_IDS], ["gemini_cli"]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v124-"));
    try {
      fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
        order: ["gclaude", "gemini_cli", "gemini", "claude"], priorities: { gemini_cli: "burn", gemini: "save" },
        settings: { enabled: { gemini_cli: true, codex: true }, cliOverrides: { gemini: "C:\\x\\gemini.cmd", codex: "C:\\x\\codex.cmd" } },
        setupPreset: { selectedClis: ["agy", "gemini", "claude"], localModels: false, appliedAt: 5, dismissed: false },
      }));
      const st = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json") }).state;
      assert.ok(!st.order.includes("gemini_cli")); assert.ok(st.order.includes("gemini"));
      assert.equal(st.priorities.gemini_cli, undefined); assert.equal(st.priorities.gemini, "save");
      assert.deepEqual(st.settings.enabled, { codex: true });
      assert.deepEqual(st.settings.cliOverrides, { codex: "C:\\x\\codex.cmd" });
      assert.deepEqual(st.setupPreset.selectedClis, ["agy", "claude"]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    assert.deepEqual(normalizeSetupPreset({ selectedClis: ["gemini"] }).selectedClis, []);
    assert.deepEqual(stripRemovedProviders({ order: ["gemini_cli"], priorities: {} }), { order: [], priorities: {} });
  });
});

// ============================================================ v1.2.4: Add project modal + native folder picker
describe("v1.2.4 Add project: New Project placeholder + win_pick_folder", () => {
  const app = read("web", "app.js");
  const modal = app.slice(app.indexOf("function addProjectModal()"), app.indexOf("// ------------------------------------------------------------------ markdown"));

  test("Name is a placeholder only (\"New Project\"), never a pre-filled fake value", () => {
    assert.match(modal, /<input name="name" required maxlength="120" placeholder="New Project">/);
    assert.doesNotMatch(app, /atlas-web/);
    assert.doesNotMatch(modal, /name="name"[^>]*value=/);
  });

  test("Folder path: click + Browse… open win_pick_folder; typing / pasting still works; empty Name auto-filled", () => {
    assert.match(modal, /shellInvoke\("win_pick_folder"/);
    assert.match(modal, /data-browse[^>]*>Browse…</);
    assert.match(modal, /f\.path\.addEventListener\("click"/);
    assert.match(modal, /f\.path\.addEventListener\("input", \(\) => \{ manual = true; \}\)/);
    assert.match(modal, /if \(!f\.name\.value\.trim\(\) && name\) f\.name\.value = name/);
    assert.doesNotMatch(modal, /name="path"[^>]*readonly/, "path box never read-only");
  });

  test("projectNameFromFolder: basename of the picked folder, never a drive root", () => {
    assert.equal(projectNameFromFolder("C:\\Code\\my-app"), "my-app");
    assert.equal(projectNameFromFolder("C:\\Code\\my-app\\"), "my-app");
    assert.equal(projectNameFromFolder("/srv/www/site"), "site");
    for (const v of ["C:\\", "C:", "", "  ", "/", null]) assert.equal(projectNameFromFolder(v), "", String(v));
  });

  test("win_pick_folder: Rust IFileOpenDialog (pick folders, file system, must exist), owned by the window; wired in build.rs + capability", () => {
    const lib = read("src-tauri", "src", "lib.rs");
    assert.match(lib, /#\[tauri::command\]\s+async fn win_pick_folder\(window: tauri::Window/);
    assert.match(lib, /CoCreateInstance\(&FileOpenDialog/);
    assert.match(lib, /FOS_PICKFOLDERS \| FOS_FORCEFILESYSTEM \| FOS_PATHMUSTEXIST/);
    assert.match(lib, /dlg\.Show\(parent\)/);
    assert.match(lib, /window\.hwnd\(\)/);
    assert.match(lib, /generate_handler!\[[^\]]*win_pick_folder/);
    assert.doesNotMatch(lib.slice(lib.indexOf("fn pick_folder_native")), /powershell/i);
    assert.match(read("src-tauri", "build.rs"), /"win_pick_folder"/);
    assert.ok(JSON.parse(read("src-tauri", "capabilities", "default.json")).permissions.includes("allow-win-pick-folder"));
    const cargo = read("src-tauri", "Cargo.toml");
    for (const f of ["Win32_UI_Shell", "Win32_System_Com", "Win32_System_JobObjects"]) assert.ok(cargo.includes(`"${f}"`), f);
  });

  test("path row never adds a horizontal scrollbar", () => {
    const css = read("web", "styles.css");
    assert.match(css, /\.path-row \{[^}]*min-width: 0/);
    assert.match(css, /\.path-row input \{[^}]*min-width: 0/);
    assert.match(css, /overflow-x: hidden/);
  });
});

// ============================================================ v1.2.4: zero-flash relay (Job Object + no agy bg-updater)
describe("v1.2.4 maybe_exec_hidden: Job Object + zero-flash env", () => {
  const main = read("src-tauri", "src", "main.rs");

  test("relay enters a KILL_ON_JOB_CLOSE job BEFORE spawning, keeps CREATE_NO_WINDOW", () => {
    assert.match(main, /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
    assert.match(main, /SetInformationJobObject\(\s*job,\s*JobObjectExtendedLimitInformation/);
    assert.match(main, /AssignProcessToJobObject\(job, GetCurrentProcess\(\)\)/);
    const fn = main.slice(main.indexOf("fn maybe_exec_hidden"));
    assert.ok(fn.indexOf("enter_kill_on_close_job()") < fn.indexOf("Command::new(&spec.target)"), "job before spawn: no race window");
    assert.match(fn, /const CREATE_NO_WINDOW: u32 = 0x0800_0000;\s+cmd\.creation_flags\(CREATE_NO_WINDOW\)/);
    assert.doesNotMatch(main, /CloseHandle\(job\)/, "the job handle lives exactly as long as the relay");
  });

  test("relay + Node children get AGY_CLI_DISABLE_AUTO_UPDATE=true (agy's official switch: no --bg-updater grandchild)", () => {
    assert.match(main, /\("AGY_CLI_DISABLE_AUTO_UPDATE", "true"\)/);
    assert.match(main, /if std::env::var_os\(k\)\.is_none\(\)/, "a value the user set explicitly wins");
    assert.deepEqual({ ...ZERO_FLASH_ENV }, { AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    assert.deepEqual(withZeroFlashEnv({ PATH: "x" }), { PATH: "x", AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    assert.equal(withZeroFlashEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "0" }).AGY_CLI_DISABLE_AUTO_UPDATE, "0");
    assert.match(read("server", "runners.mjs"), /const childEnv = withZeroFlashEnv\(stripAccessToken\(env\)\)/);
  });

  test("execHidden passes the zero-flash env, windowsHide and no access token to every child", () => {
    let seen = null;
    execHidden("agy.exe", ["usage", "--json"], { env: { PATH: "p", HIVEMIND_ACCESS_TOKEN: "t" }, execFileImpl: (f, a, o) => { seen = { f, a, o }; } });
    assert.equal(seen.o.windowsHide, true);
    assert.equal(seen.o.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.equal(seen.o.env.HIVEMIND_ACCESS_TOKEN, undefined);
  });

  test("kill-on-close job is OPT-IN: only entered when --reap-tree follows --exec-hidden / --exec-hidden-cmd", () => {
    const fn = main.slice(main.indexOf("fn maybe_exec_hidden"), main.indexOf("fn main()"));
    // v1.2.26 R4: the argv parsing moved into the pure (Rust unit-tested) parse_exec_hidden
    assert.match(main, /let reap_tree = args\.get\(i\)\.and_then\(\|a\| a\.to_str\(\)\) == Some\("--reap-tree"\);/);
    assert.match(fn, /if spec\.reap_tree \{\s+let _in_job = enter_kill_on_close_job\(\);/, "job only inside the reap_tree branch");
    assert.equal(fn.match(/enter_kill_on_close_job\(\)/g).length, 1, "no unconditional job entry");
  });

  test("execHidden (probes) and bee runs (runners.mjs) pass --reap-tree; spawnHidden default & interactive terminal never do", () => {
    const helper = "C:\\hm\\hivemind-desktop.exe";
    const ro = { platform: "win32", exists: () => true };
    let seen = null;
    execHidden("agy.exe", ["usage", "--json"], { execHelper: helper, resolveOptions: ro, execFileImpl: (f, a) => { seen = { f, a }; } });
    assert.equal(seen.f, helper);
    assert.deepEqual(seen.a, ["--exec-hidden", "--reap-tree", "agy.exe", "usage", "--json"]);
    execHidden("C:\\x\\tool.bat", ["a"], { execHelper: helper, resolveOptions: { ...ro, readFile: () => "@echo off" }, execFileImpl: (f, a) => { seen = { f, a }; } });
    assert.deepEqual(seen.a.slice(0, 2), ["--exec-hidden-cmd", "--reap-tree"]);
    execHidden("agy.exe", [], { execHelper: helper, resolveOptions: ro, reapTree: false, execFileImpl: (f, a) => { seen = { f, a }; } });
    assert.equal(seen.a[1], "--reap-tree", "probes always reap");
    let spawned = null;
    spawnHidden("agy.exe", ["chat"], { execHelper: helper, resolveOptions: ro, spawnImpl: (f, a) => { spawned = { f, a }; } });
    assert.deepEqual(spawned.a, ["--exec-hidden", "agy.exe", "chat"]);
    assert.ok(!wrapWithExecHelper({ file: "agy.exe", args: [] }, { execHelper: helper, resolveOptions: ro }).args.includes("--reap-tree"), "wrapWithExecHelper defaults to no reap");
    const term = read("server", "terminal.mjs");
    assert.doesNotMatch(term, /reapTree:\s*true|--reap-tree"/);
    assert.match(term, /reapTree: false/);
    assert.match(term, /withZeroFlashEnv\(stripAccessToken\(/, "terminal children get the zero-flash env too");
    const runners = read("server", "runners.mjs");
    assert.match(runners, /reapTree: true/, "v1.2.24: every bee run gets kernel kill-on-close Job Object reaping");
  });

  test("version synced everywhere; zero npm dependencies; this suite is part of npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
    assert.ok(pkg.scripts.test.includes("tests/v124_polish.test.mjs"));
    assert.match(read("CHANGELOG.md"), /^## v1\.2\.4$/m);
  });
});
