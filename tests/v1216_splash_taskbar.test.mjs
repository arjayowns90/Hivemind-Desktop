// v1.2.16 splash glow without hard edges + Windows 10 taskbar / Alt+Tab registration:
//   node --test tests/v1216_splash_taskbar.test.mjs
// Pure static / numeric checks on files. Fully offline: no app, no browser, no window is ever launched.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const LIB = read("src-tauri", "src", "lib.rs");
const HTML = read("web", "splash.html");
const JS = read("web", "splash.js");
const CONF = JSON.parse(read("src-tauri", "tauri.conf.json"));
const SPLASH = CONF.app.windows.find((w) => w.label === "splash");

/** Body of `fn <name>` (from its signature to the first closing brace at column 0). */
function fnBody(name) {
  const start = LIB.indexOf(`fn ${name}(`);
  assert.ok(start >= 0, `fn ${name} exists`);
  const end = LIB.indexOf("\n}\n", start);
  assert.ok(end > start, `fn ${name} has a body`);
  return LIB.slice(start, end + 2);
}
/** Asserts every needle occurs in `hay`, in this order. */
function assertOrder(hay, needles, what) {
  let at = -1;
  for (const n of needles) {
    const i = hay.indexOf(n, at + 1);
    assert.ok(i > at, `${what}: "${n}" after the previous step`);
    at = i;
  }
}

// ------------------------------------------------------------------ splash CSS geometry
const STYLE = HTML.slice(HTML.indexOf("<style>"), HTML.indexOf("</style>"));
const MEDIA_SMALL = STYLE.slice(STYLE.indexOf("@media (max-height: 800px)"), STYLE.indexOf("@keyframes hivePulse"));
const BASE_CSS = STYLE.replace(MEDIA_SMALL, "");
/** Declarations of the first `<sel> {` rule in `css` as a map. */
function rule(css, sel) {
  const m = new RegExp(`\\${sel} \\{([^}]*)\\}`).exec(css);
  assert.ok(m, `${sel} rule`);
  const decl = {};
  for (const part of m[1].split(/;(?![^(]*\))/)) {
    const i = part.indexOf(":");
    if (i > 0) decl[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return decl;
}
const pct = (v) => { const m = /^(-?[\d.]+)%$/.exec(v === undefined || v === "0" ? "0%" : v); assert.ok(m, `percent value: ${v}`); return Number(m[1]) / 100; };
const blurPx = (d) => Number(/blur\(([\d.]+)px\)/.exec(d.filter || "")?.[1] ?? 0);
const PULSE_MAX_SCALE = Number(/50% \{ opacity: 1; transform: scale\(([\d.]+)\); \}/.exec(STYLE)?.[1]);

const hero = rule(BASE_CSS, ".hero");
const HERO_H = Number(/^([\d.]+)px$/.exec(hero.height)[1]);
const HERO_W = (HERO_H * 998) / 919;
const HERO_UP = Number(/^calc\(50% - ([\d.]+)px\)$/.exec(hero.top)[1]);
const GLOWS = [".halo", ".glow", ".seams", ".flashbloom"];

/** Visible extent of a glow layer in window px: its gradient reaches alpha 0 at `lastStop` of closest-side. */
function glowGap(sel, winW, winH, override = {}) {
  const d = { ...rule(BASE_CSS, sel), ...override };
  const grad = /radial-gradient\((.*)\)$/.exec(d.background)?.[1];
  assert.ok(grad, `${sel}: radial-gradient background`);
  const stops = [...grad.matchAll(/rgba\(([^)]*)\)(?: ([\d.]+)%)?/g)].map((m) => ({ a: Number(m[1].split(",")[3]), at: m[2] === undefined ? null : Number(m[2]) }));
  const last = stops.at(-1);
  const animated = /hivePulse/.test(d.animation || "");
  const scale = animated ? PULSE_MAX_SCALE : 1;
  const heroL = winW / 2 - HERO_W / 2, heroT = winH / 2 - HERO_UP;
  const l = heroL + pct(d.left) * HERO_W, t = heroT + pct(d.top) * HERO_H, w = pct(d.width) * HERO_W, h = pct(d.height) * HERO_H;
  const cx = l + w / 2, cy = t + h / 2, rx = (w / 2) * scale * (last.at / 100), ry = (h / 2) * scale * (last.at / 100);
  const blur = blurPx(d);
  return { grad, stops, last, blur, gaps: { top: cy - ry - 3 * blur, bottom: winH - (cy + ry) - 3 * blur, left: cx - rx - 3 * blur, right: winW - (cx + rx) - 3 * blur } };
}

describe("BUG 1: the splash glow never touches a window border or its own box", () => {
  test("splash window is 1240 x 860, transparent, frameless, centered", () => {
    assert.deepEqual({ w: SPLASH.width, h: SPLASH.height, t: SPLASH.transparent, d: SPLASH.decorations, c: SPLASH.center, s: SPLASH.shadow },
      { w: 1240, h: 860, t: true, d: false, c: true, s: false });
  });

  test("the 494 px hero sits centered with ~135-185 px clear above / below and ~350 px at the sides", () => {
    assert.equal(HERO_H, 494);
    assert.match(hero.transform, /translateX\(-50%\)/); assert.equal(hero.left, "50%");
    const top = SPLASH.height / 2 - HERO_UP;
    assert.ok(top >= 130 && top <= 185, `top padding ${top}`);
    const side = (SPLASH.width - HERO_W) / 2;
    assert.ok(side >= 340 && side <= 360, `side padding ${side}`);
    const loaderTop = Number(/^calc\(50% \+ ([\d.]+)px\)$/.exec(rule(BASE_CSS, ".loader").top)[1]);
    const heroBottom = HERO_H - HERO_UP;
    assert.ok(loaderTop > heroBottom && loaderTop - heroBottom <= 20, `loader just below the hero (${heroBottom} -> ${loaderTop})`);
    assert.ok(SPLASH.height / 2 + loaderTop + 60 <= SPLASH.height - 130, "~135+ px clear below the loader");
  });

  test("every glow layer is a closest-side radial gradient fading to alpha 0 by <= 85 % (no > 50 % ellipse overflow)", () => {
    for (const sel of GLOWS) assert.doesNotMatch(rule(BASE_CSS, sel).background, /ellipse/, `${sel}: no fixed-size ellipse gradient`);
    assert.doesNotMatch(HTML, /ellipse 58% 56%|ellipse 55% 52%/);
    for (const sel of GLOWS) {
      const { grad, stops, last } = glowGap(sel, SPLASH.width, SPLASH.height);
      assert.match(grad, /^closest-side, /, `${sel} uses closest-side`);
      assert.ok(stops.length >= 3, `${sel}: multi-stop`);
      assert.equal(last.a, 0, `${sel}: last stop fully transparent`);
      assert.ok(last.at !== null && last.at <= 85, `${sel}: alpha 0 by ${last.at}% <= 85%`);
      const at = stops.slice(1).map((s) => s.at);
      assert.ok(at.every((v, i) => v !== null && (i === 0 || v > at[i - 1])), `${sel}: ascending stops ${at}`);
      assert.ok(stops.every((s, i) => i === 0 || s.a <= stops[i - 1].a), `${sel}: alpha only fades outward`);
    }
  });

  test("halo + glow are wide and soft, and (with 3 x blur, at peak pulse scale) stay inside the 1240 x 860 window", () => {
    assert.ok(PULSE_MAX_SCALE > 1 && PULSE_MAX_SCALE < 1.05);
    const halo = rule(BASE_CSS, ".halo");
    assert.ok(pct(halo.width) >= 1.2, "the halo spreads wider than the hive");
    for (const sel of GLOWS) {
      const { gaps, blur } = glowGap(sel, SPLASH.width, SPLASH.height);
      for (const [side, gap] of Object.entries(gaps)) assert.ok(gap > blur && gap > 0, `${sel} ${side}: ${gap.toFixed(1)} px clear after blur ${blur}px`);
    }
  });

  test("a small monitor (window clamped to 1366 x 728): the tighter @media glow still never reaches the border", () => {
    const media = MEDIA_SMALL;
    assert.ok(media.length > 30, "@media (max-height: 800px) rule");
    for (const sel of [".halo", ".glow"]) {
      const { gaps } = glowGap(sel, 1366, 728, rule(media, sel));
      for (const [side, gap] of Object.entries(gaps)) assert.ok(gap >= 0, `${sel} ${side}: ${gap.toFixed(1)} px`);
    }
    for (const sel of [".seams", ".flashbloom"]) {
      const { gaps } = glowGap(sel, 1366, 728);
      for (const [side, gap] of Object.entries(gaps)) assert.ok(gap >= 0, `${sel} ${side}: ${gap.toFixed(1)} px`);
    }
  });

  test("#fx-canvas radial glows stay >= 40 px from every canvas edge", () => {
    const arr = (name) => JSON.parse(new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]);`).exec(JS)[1].replace(/,\s*\]/g, "]"));
    const HOLES = arr("HOLES"), TOWER = arr("TOWER_CENTER"), SEAMS = arr("SEAMS");
    assert.match(JS, /const EDGE_PAD = 40;/);
    assert.match(JS, /const edgeSafe = \(x, y, r\) => Math\.max\(0, Math\.min\(r, x - EDGE_PAD, y - EDGE_PAD, W - EDGE_PAD - x, H - EDGE_PAD - y\)\);/);
    for (const re of [/const cr = edgeSafe\(cx, cy, 0\.34 \* hive\.w\);/, /const r = edgeSafe\(hx, hy, \(face === 0 \? 16 : 11\) \* hive\.s\);/,
      /const R = edgeSafe\(hx, hy, \(78 \+ 40 \* L\) \* hive\.s\);/, /const r = edgeSafe\(hx, hy, \(36 \+ 26 \* L\) \* hive\.s\);/]) assert.match(JS, re);
    // at the real 1240 x 860 size the guard never even has to shrink anything
    const W = SPLASH.width, H = SPLASH.height, hx0 = W / 2 - HERO_W / 2, hy0 = H / 2 - HERO_UP, s = HERO_W / 998;
    const gap = (x, y, r) => Math.min(x - r, y - r, W - x - r, H - y - r);
    const circles = [[hx0 + TOWER[0] * HERO_W, hy0 + TOWER[1] * HERO_H, 0.34 * HERO_W],
      ...HOLES.map(([x, y]) => [hx0 + x * HERO_W, hy0 + y * HERO_H, (78 + 40) * s]),
      ...SEAMS.map(([x, y]) => [hx0 + x * HERO_W, hy0 + y * HERO_H, 0.14 * HERO_W])];
    for (const [x, y, r] of circles) assert.ok(gap(x, y, r) >= 40, `glow at ${x.toFixed(0)},${y.toFixed(0)} r ${r.toFixed(0)}: ${gap(x, y, r).toFixed(0)} px from the edge`);
  });
});

describe("BUG 2: main is registered with the Windows 10 taskbar and Alt+Tab", () => {
  test("Cargo.toml enables the windows-rs Shell + COM features", () => {
    const cargo = read("src-tauri", "Cargo.toml");
    for (const f of ["Win32_UI_Shell", "Win32_System_Com", "Win32_UI_WindowsAndMessaging", "Win32_Graphics_Dwm"]) assert.match(cargo, new RegExp(`"${f}"`), f);
  });

  test("register_taskbar_tab: balanced STA COM init + ITaskbarList HrInit -> DeleteTab -> AddTab (v1.3.25: no ActivateTab / SetActiveAlt)", () => {
    const body = fnBody("register_taskbar_tab");
    assert.match(LIB, /#\[cfg\(windows\)\]\nfn register_taskbar_tab\(hwnd: windows::Win32::Foundation::HWND\)/);
    assert.match(body, /CoInitializeEx\(None, COINIT_APARTMENTTHREADED\)/);
    assert.match(body, /let owns_init = init\.is_ok\(\);/);
    assert.match(body, /if owns_init \|\| init == RPC_E_CHANGED_MODE \{/, "an MTA thread still registers the tab");
    assert.match(body, /if owns_init \{\n\s+CoUninitialize\(\);/, "CoUninitialize only for our own successful init");
    assert.match(body, /CoCreateInstance::<_, ITaskbarList>\(&TaskbarList, None, CLSCTX_INPROC_SERVER\)/);
    assertOrder(body, ["taskbar.HrInit()", "taskbar.DeleteTab(hwnd)", "taskbar.AddTab(hwnd)", "CoUninitialize()"], "ITaskbarList sequence");
    // v1.3.25: ActivateTab / SetActiveAlt pin Explorer's active button and break taskbar click minimize / restore.
    assert.doesNotMatch(body, /\.(ActivateTab|SetActiveAlt)\(/);
  });

  test("ensure_app_window_style: WS_EX_APPWINDOW, never WS_EX_TOOLWINDOW, and a WS_SYSMENU", () => {
    const body = fnBody("ensure_app_window_style");
    assert.match(body, /\(ex \| WS_EX_APPWINDOW\.0 as isize\) & !\(WS_EX_TOOLWINDOW\.0 as isize\)/);
    assert.match(body, /SetWindowLongPtrW\(hwnd, GWL_STYLE, style \| WS_SYSMENU\.0 as isize\)/);
  });

  test("finish_reveal: uncloak, then an uncloaked SW_HIDE -> SW_SHOWNA under the reveal window, register, settle, destroy", () => {
    const re = fnBody("reannounce_uncloaked");
    assertOrder(re, ["ensure_app_window_style(hwnd)", "ShowWindow(hwnd, SW_HIDE)", "ShowWindow(hwnd, SW_SHOWNA)"], "reannounce_uncloaked");
    assertOrder(fnBody("finish_reveal"), ["set_cloak(&main, false)", "reannounce_uncloaked(hwnd)", "ensure_taskbar_presence(&main)",
      "std::thread::sleep(REVEAL_UNCLOAK_SETTLE)", "reveal.destroy()"], "finish_reveal");
    assert.match(LIB, /const REVEAL_UNCLOAK_SETTLE: Duration = Duration::from_millis\(40\);/);
  });

  test("ensure_taskbar_presence registers the tab; boot runs it after splash.close() right before main.set_focus()", () => {
    assertOrder(fnBody("ensure_taskbar_presence"), ["main.set_skip_taskbar(false)", "ensure_app_window_style(hwnd)", "register_taskbar_tab(hwnd)"], "ensure_taskbar_presence");
    const boot = fnBody("boot");
    assertOrder(boot, ["splash.close()", "finish_reveal(&app);", "ensure_taskbar_presence(&main);", "let _ = main.set_focus();"], "boot handoff");
    assert.match(boot, /ensure_taskbar_presence\(&main\);\n {4}let _ = main\.set_focus\(\);\n\}/);
    assert.match(fnBody("show_main"), /ensure_taskbar_presence\(&main\)/, "tray restore");
    assertOrder(fnBody("surface_running_instance"), ["ensure_app_window_style(hwnd)", "ShowWindow(hwnd, SW_SHOW)", "register_taskbar_tab(hwnd)", "SetForegroundWindow(hwnd)"], "single-instance restore");
  });

  test("v1.2.17: the splash window is fitted to the whole monitor at startup (supersedes the v1.2.16 work-area clamp)", () => {
    const body = fnBody("fit_splash_to_monitor");
    assert.match(body, /splash\.primary_monitor\(\)/);
    assert.match(body, /splash\.set_size\(PhysicalSize::new\(size\.width, size\.height\)\)/);
    // v1.3.30: the splash is built in create_splash() (skipped in test-background mode and for a seamless-handoff child)
    assert.match(fnBody("create_splash"), /\.additional_browser_args\(webview_args\(\)\)\.build\(\) \{\n\s+fit_splash_to_monitor\(&splash\);/);
    assert.match(LIB, /if !test_background_mode\(\) && handoff_args\(\)\.is_none\(\) \{\n\s+create_splash\(&handle\);\n\s+\}\n\s+std::thread::spawn\(move \|\| boot\(handle\)\);/);
  });
});

describe("v1.2.16 release hygiene", () => {
  test("version synced everywhere + CHANGELOG entry + suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(pkg.scripts.test, /tests\/v1216_splash_taskbar\.test\.mjs/);
    assert.match(CONF.version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const cl = read("CHANGELOG.md");
    assert.ok(cl.indexOf("## v1.2.16") > 0 && cl.indexOf("## v1.2.16") < cl.indexOf("## v1.2.15"));
    const entry = cl.slice(cl.indexOf("## v1.2.16"), cl.indexOf("## v1.2.15"));
    for (const s of ["1240 x 860", "taskbar", "Alt+Tab"]) assert.ok(entry.includes(s), s);
    assert.deepEqual(Object.keys(pkg.dependencies || {}), []); assert.deepEqual(Object.keys(pkg.devDependencies || {}), []);
  });

  test("LF line endings and zero horizontal scrollbars in every file v1.2.16 touched", () => {
    const touched = ["web/splash.html", "web/splash.js", "src-tauri/src/lib.rs", "src-tauri/tauri.conf.json", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
      "package.json", "README.md", "CHANGELOG.md", "tests/v1216_splash_taskbar.test.mjs"];
    for (const f of touched) assert.ok(!read(f).includes("\r\n"), `${f} uses LF`);
    for (const f of ["web/splash.html", "web/splash.js"]) assert.doesNotMatch(read(f), /overflow-x\s*:\s*(?:auto|scroll)\b/, f);
  });

  test("privacy: zero personal names, handles or user paths in the touched files", () => {
    // built from parts so this file never contains the strings it looks for
    const bad = [new RegExp(`\\b${"R"}${"ob"}\\b`), new RegExp(`${"ar"}${"jay"}`, "i"), new RegExp(`${"2"}${"cord"}`, "i"), new RegExp(`[\\\\/]Users[\\\\/]${"r"}${"ob"}\\b`, "i")];
    for (const f of ["web/splash.html", "web/splash.js", "src-tauri/src/lib.rs", "CHANGELOG.md", "README.md", "tests/v1216_splash_taskbar.test.mjs"]) {
      const t = read(f);
      for (const re of bad) assert.doesNotMatch(t, re, `${f} ~ ${re}`);
    }
  });
});
