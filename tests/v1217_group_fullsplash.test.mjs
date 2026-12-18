// v1.2.17 collapsible Hivemind thread group + full-monitor click-through splash:
//   node --test tests/v1217_group_fullsplash.test.mjs
// Pure static / unit checks on files. Fully offline: no app, no browser, no window is ever launched.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliIconSvg, cliBadgeHtml, CLI_ICON_KEYS, CLI_ICON_COLORS } from "../web/cli_icons.js";
import { groupThreadsByOrigin } from "../web/composer_menu.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const APP = read("web", "app.js");
const CSS = read("web", "styles.css");
const LIB = read("src-tauri", "src", "lib.rs");
const HTML = read("web", "splash.html");
const JS = read("web", "splash.js");

/** Body of `fn <name>` (from its signature to the first closing brace at column 0). */
function fnBody(name) {
  const start = LIB.indexOf(`fn ${name}(`);
  assert.ok(start >= 0, `fn ${name} exists`);
  const end = LIB.indexOf("\n}\n", start);
  assert.ok(end > start, `fn ${name} has a body`);
  return LIB.slice(start, end + 2);
}
const RENDER = APP.slice(APP.indexOf("function renderSidebar()"), APP.indexOf("/** v1.2.18: make a project active WITHOUT switching"));

describe("collapsible Hivemind (N) thread group", () => {
  test("native threads render under a Hivemind pill header with the hexagon badge, before the imported groups", () => {
    assert.ok(RENDER.length > 200, "renderSidebar found");
    assert.match(RENDER, /if \(model\.folders\.length \|\| model\.loose\.length\) \{/, "v1.2.18: shown when there is any project or native thread");
    // v1.2.18: chevron + label wrapped (.tg-chev / .tg-lbl) so narrow sidebars ellipsize inside the pill; full-name tooltip
    assert.match(RENDER, /<li class="thread-group thread-group-hivemind"><button data-origin="hivemind" aria-expanded="\$\{!folded\}" data-tip="Hivemind \(\$\{model\.nativeCount\}\)"><span class="tg-chev" aria-hidden="true">\$\{folded \? "▸" : "▾"\}<\/span><span class="cli-badge" data-cli="hivemind"/);
    // v1.2.18: a fixed gradient id keeps an unchanged sidebar byte-identical, so setHtml does not rebuild it
    assert.match(RENDER, /\$\{cliIconSvg\("hivemind", \{ size: 14, id: "hmdcli-side-hivemind" \}\)\}<\/span><span class="tg-lbl">Hivemind \(\$\{model\.nativeCount\}\)<\/span>(?:\$\{foldedUnreadHtml\([^\n]*?\)\})?<\/button><\/li>/); // v1.3.29: optional folded-unread dot
    assert.match(RENDER, /rows\.push\(\.\.\.model\.loose\.map\(\(t\) => threadRow\(t\)\)\);/, "v1.2.18: loose native threads inside the (unfolded) Hivemind group");
    assert.ok(RENDER.indexOf('data-origin="hivemind"') < RENDER.indexOf("for (const [origin, items] of model.groups)"), "Hivemind group is first");
    assert.doesNotMatch(RENDER, /const rows = native\.map\(threadRow\);/, "native threads are no longer ungrouped");
    assert.match(APP, /^import \{ cliBadgeHtml, cliIconKey, cliIconSvg \} from "\.\/cli_icons\.js";$/m);
  });

  test("expanded by default; the click toggles + persists the fold state like the other groups", () => {
    assert.match(RENDER, /const folded = lsGet\("hmd_fold_hivemind"\) === "1";/, "unset storage = expanded");
    // the shared [data-origin] click handler flips aria-expanded into hmd_fold_<origin> and re-renders
    assert.match(APP, /lsSet\("hmd_fold_" \+ group\.dataset\.origin, group\.getAttribute\("aria-expanded"\) === "true" \? "1" : "0"\);\n\s+renderSidebar\(\); return;/);
    // a simulated toggle round-trip with the same rule
    const store = new Map();
    const isFolded = () => store.get("hmd_fold_hivemind") === "1";
    const click = () => store.set("hmd_fold_hivemind", !isFolded() ? "1" : "0");
    assert.equal(isFolded(), false); click(); assert.equal(isFolded(), true); click(); assert.equal(isFolded(), false);
  });

  test("native vs imported split is unchanged (imported chats keep their CLI groups)", () => {
    const { native, groups } = groupThreadsByOrigin([{ id: "a" }, { id: "b", importedFrom: "claude" }, { id: "c" }]);
    assert.deepEqual(native.map((t) => t.id), ["a", "c"]);
    assert.deepEqual([...groups.keys()], ["claude"]);
  });

  test("honey-gold hexagon badge: self-contained SVG, not a user-customizable CLI key", () => {
    const svg = cliIconSvg("hivemind", { size: 14 });
    // fresh unique gradient ids by default; a passed id makes repeated renders byte-identical (sidebar memo)
    assert.notEqual(cliIconSvg("hivemind", { size: 14 }), cliIconSvg("hivemind", { size: 14 }));
    assert.equal(cliIconSvg("hivemind", { size: 14, id: "x1" }), cliIconSvg("hivemind", { size: 14, id: "x1" }));
    assert.match(svg, /^<svg [^>]*data-cli="hivemind"[^>]*viewBox="0 0 24 24"/);
    assert.match(svg, /<polygon points="12,\.8 21\.7,6\.4 21\.7,17\.6 12,23\.2 2\.3,17\.6 2\.3,6\.4"/, "hexagon outline");
    for (const c of ["#fcd34d", "#d97706"]) assert.ok(svg.includes(c), `honey gold ${c}`);
    assert.doesNotMatch(svg, /href|<image|<img|<script|\son\w+=|https?:|data:|<foreignObject|<use\b/i);
    assert.equal(CLI_ICON_COLORS.hivemind, "#f5b301");
    assert.ok(!CLI_ICON_KEYS.includes("hivemind"), "server appearance keys unchanged");
    assert.ok(cliBadgeHtml("hivemind", { hivemind: "data:image/png;base64,AAAA" }).startsWith("<svg"), "never swapped for a custom image");
  });

  test("the hexagon badge is not clipped to a circle", () => {
    assert.match(CSS, /\.cli-badge\[data-cli="hivemind"\] \{ border-radius: 0; overflow: visible;/);
    assert.match(CSS, /\.cli-badge\[data-cli="hivemind"\] svg \{ border-radius: 0; \}/);
    assert.match(CSS, /\[data-orient="horizontal"\] \.thread-group button \{ border-radius: 99px; white-space: nowrap; \}/, "strip mode pills");
  });
});

describe("full-monitor click-through splash", () => {
  test("lib.rs sizes the splash to the primary monitor's physical position + size (current monitor fallback)", () => {
    const body = fnBody("fit_splash_to_monitor");
    assert.match(body, /match splash\.primary_monitor\(\) \{\n\s+Ok\(Some\(mon\)\) => Some\(mon\),\n\s+_ => splash\.current_monitor\(\)\.ok\(\)\.flatten\(\),/);
    assert.match(body, /let pos = mon\.position\(\);/);
    assert.match(body, /let size = mon\.size\(\);/);
    assert.match(body, /splash\.set_position\(PhysicalPosition::new\(pos\.x, pos\.y\)\)/);
    assert.match(body, /splash\.set_size\(PhysicalSize::new\(size\.width, size\.height\)\)/);
    assert.ok(!LIB.includes("fit_splash_to_work_area"), "old work-area clamp removed");
    // v1.3.30: built in create_splash() (same from_config + webview_args path), called right before boot
    assert.match(fnBody("create_splash"), /WebviewWindowBuilder::from_config\(app, &splash_cfg\)[\s\S]{0,220}fit_splash_to_monitor\(&splash\);/, "fitted as soon as it is built");
    assert.match(LIB, /create_splash\(&handle\);[\s\S]{0,40}std::thread::spawn\(move \|\| boot\(handle\)\);/, "runs at startup before boot");
  });

  test("click-through on startup, mute button hit-zone clickable, clickable again in fail() for the Quit button", () => {
    assert.match(fnBody("fit_splash_to_monitor"), /let _ = splash\.set_ignore_cursor_events\(true\);/);
    assert.match(fnBody("fit_splash_to_monitor"), /spawn_splash_mute_hit_watcher\(/);
    const fail = fnBody("fail");
    assert.match(fail, /let _ = splash\.set_ignore_cursor_events\(false\);\n\s+let _ = splash\.show\(\);/);
    assert.equal(LIB.split("set_ignore_cursor_events(true)").length - 1, 1, "only the startup fit enables click-through");
  });

  test("splash.html keeps the .hero at its crisp native 494 px height, centered (never stretched)", () => {
    const style = HTML.slice(HTML.indexOf("<style>"), HTML.indexOf("</style>"));
    assert.match(style, /\.hero \{ position: absolute; left: 50%; top: calc\(50% - 295px\); height: 494px; aspect-ratio: 998 \/ 919; transform: translateX\(-50%\); \}/);
    assert.equal((style.match(/\.hero \{/g) || []).length, 1, "no other .hero sizing rule");
    assert.doesNotMatch(style, /\.hero \{[^}]*(?:vh|vw|100%)/, "hero never sized from the viewport");
    assert.match(style, /\.loader \{ position: absolute; left: 50%; top: calc\(50% \+ 213px\);/);
    assert.match(style, /#fx-canvas, #bee-canvas \{ position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; \}/);
  });

  test("bees spawn from the real viewport edges and stay brisk on ultrawide screens", () => {
    assert.match(JS, /W = window\.innerWidth; H = window\.innerHeight;/);
    assert.match(JS, /if \(side === "left"\) return \[-m, /); assert.match(JS, /if \(side === "right"\) return \[W \+ m, /);
    assert.match(JS, /const travelScale = \(\) => clamp\(Math\.hypot\(W, H\) \/ BASE_DIAG, 1, 3\.2\);/);
    assert.match(JS, /this\.dur = clamp\(len \/ \(rand\(180, 360\) \* travelScale\(\)\), BEE_MIN_DUR, BEE_MAX_DUR\);/);
    assert.match(JS, /this\.dur = Math\.min\(ZOOM_MAX_DUR, \(W \+ 80\) \/ \(rand\(520, 780\) \* travelScale\(\)\)\);/);
    // TDZ: clamp is declared before the bee code that calls it
    assert.ok(JS.indexOf("const clamp = ") < JS.indexOf("const travelScale = "));
    // simulate trip durations: the farthest edge-to-hive trip on a 5120 x 1440 screen stays <= 4.2 s
    const BASE = Math.hypot(1240, 860), clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    for (const [W, H] of [[1240, 860], [1920, 1080], [2560, 1440], [3440, 1440], [5120, 1440]]) {
      const scale = clamp(Math.hypot(W, H) / BASE, 1, 3.2);
      const far = Math.hypot(W / 2, H / 2) * 1.25;
      const slowest = clamp(far / (180 * scale), 0.9, 4.2);
      assert.ok(slowest <= 4.2, `${W}x${H}: ${slowest.toFixed(2)} s`);
      assert.ok(far / (360 * scale) > 0.3, `${W}x${H}: never a teleport`);
    }
    // the glow guard still uses the real canvas size
    assert.match(JS, /const edgeSafe = \(x, y, r\) => Math\.max\(0, Math\.min\(r, x - EDGE_PAD, y - EDGE_PAD, W - EDGE_PAD - x, H - EDGE_PAD - y\)\);/);
  });
});

describe("v1.2.17 release hygiene", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test + zero npm dependencies", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.scripts.test, /tests\/v1217_group_fullsplash\.test\.mjs/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.17") > 0 && cl.indexOf("## v1.2.17") < cl.indexOf("## v1.2.16"));
    const entry = cl.slice(cl.indexOf("## v1.2.17"), cl.indexOf("## v1.2.16"));
    for (const s of ["Hivemind (N)", "hexagon", "whole primary monitor", "Quit button"]) assert.ok(entry.includes(s), s);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });

  test("LF line endings and zero horizontal scrollbars in every file v1.2.17 touched", () => {
    const touched = ["web/app.js", "web/cli_icons.js", "web/styles.css", "web/splash.html", "web/splash.js", "src-tauri/src/lib.rs",
      "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "package.json", "README.md", "CHANGELOG.md", "tests/v1217_group_fullsplash.test.mjs"];
    for (const f of touched) assert.ok(!read(f).includes("\r\n"), `${f} uses LF`);
    for (const f of ["web/app.js", "web/cli_icons.js", "web/styles.css", "web/splash.html", "web/splash.js"]) assert.doesNotMatch(read(f), /overflow-x\s*:\s*(?:auto|scroll)\b/, f);
  });

  test("privacy: zero personal names, handles or user paths in the touched files", () => {
    // built from parts so this file never contains the strings it looks for
    const bad = [new RegExp(`\\b${"R"}${"ob"}\\b`), new RegExp(`${"ar"}${"jay"}`, "i"), new RegExp(`${"2"}${"cord"}`, "i"), new RegExp(`[\\\\/]Users[\\\\/]${"r"}${"ob"}\\b`, "i")];
    for (const f of ["web/app.js", "web/cli_icons.js", "web/styles.css", "web/splash.html", "web/splash.js", "src-tauri/src/lib.rs", "CHANGELOG.md", "README.md", "tests/v1217_group_fullsplash.test.mjs"]) {
      const t = read(f);
      for (const re of bad) assert.doesNotMatch(t, re, `${f} ~ ${re}`);
    }
  });
});
