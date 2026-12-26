// Hivemind Desktop v1.2 Wave 1: restored provider colors, graphite default theme, Live Usage Minimal / Expanded helpers,
// Commands strip (13th dockable panel), responsive pane shapes and horizontal edge-dock CSS. Pure Node, no browser.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as F from "../web/flex_tree.js";
import { paneShape, NARROW_PX, TIGHT_PX } from "../web/flex_dock.js";
import { splitLead, toggleProvider, toggleEffort, insertContext, commandsHtml, PROVIDER_PILLS } from "../web/commands_strip.js";
import { fmtCountdown, fmtDelta, usageTipText, clampTipLeft, elapsedPace, DEFAULT_USAGE_MODE } from "../web/usage_chart.js";
import { DEFAULT_PROVIDER_COLORS as WEB_COLORS, DEFAULT_APPEARANCE as WEB_APPEARANCE, withDefaults } from "../web/customizer.js";
import { PROVIDER_COLORS, providerColor, setProviderColors, setProviderMeta } from "../web/api.js";
import { providerMetaPayload } from "../server/providers_meta.mjs";
import { DEFAULT_PROVIDER_COLORS, DEFAULT_APPEARANCE, migrateAppearance, normalizeAppearance } from "../server/appearance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
const EXACT = { gclaude: "#a855f7", codex: "#10b981", claude: "#f59e0b", fable: "#f43f5e", gemini: "#3b82f6" };

describe("v1.2: restored HiveMind plugin provider colors", () => {
  test("server, customizer and client defaults all use the exact plugin hexes", () => {
    setProviderMeta(providerMetaPayload()); // v2.2.2 SET-05: the web maps are filled from /api/state.providerMeta
    for (const [id, hex] of Object.entries(EXACT)) {
      assert.equal(DEFAULT_PROVIDER_COLORS[id], hex, `server ${id}`);
      assert.equal(WEB_COLORS[id], hex, `customizer ${id}`);
      assert.equal(PROVIDER_COLORS[id], hex, `api ${id}`);
    }
  });
  test("overrides still win; Reset Defaults (empty map) returns the exact hexes", () => {
    setProviderColors({ codex: "#123456" });
    assert.equal(providerColor("codex"), "#123456");
    setProviderColors({});
    for (const [id, hex] of Object.entries(EXACT)) assert.equal(providerColor(id), hex);
    assert.deepEqual(normalizeAppearance({ providerColors: {} }, { ...DEFAULT_APPEARANCE, providerColors: { fable: "#000000" } }).providerColors, {});
  });
});

describe("v1.2: Antigravity graphite default theme", () => {
  test("default CSS tokens", () => {
    const css = read("web", "styles.css");
    const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
    for (const [k, v] of Object.entries({ "--bg": "#18191c", "--panel": "#1f2023", "--surface": "#26282c", "--surface-2": "#2e3137", "--line": "#3c4043", "--text": "#e8eaed", "--text-2": "#bdc1c6", "--muted": "#9aa0a6" })) {
      assert.match(rootBlock, new RegExp(`${k}: ${v};`), k);
    }
  });
  test("divider default #3c4043 everywhere; a stored v1.1 default follows the new default", () => {
    assert.equal(DEFAULT_APPEARANCE.dividerColor, "#3c4043"); assert.equal(WEB_APPEARANCE.dividerColor, "#3c4043");
    assert.equal(migrateAppearance({ dividerColor: "#262a33" }).dividerColor, "#3c4043");
    assert.equal(migrateAppearance({ dividerColor: "#aabbcc" }).dividerColor, "#aabbcc", "a real custom color is kept");
    assert.equal(withDefaults({ dividerColor: "#262A33" }).dividerColor, "#3c4043");
  });
});

describe("v1.2: Commands strip (13th dockable panel)", () => {
  test("commands is a real panel docked right above Chat in every built-in profile", () => {
    assert.equal(F.PANEL_IDS.length, 17); assert.equal(F.PANEL_TITLES.commands, "Commands"); // v1.2.18: Projects merged into Threads; v1.2.22: + Browser; v1.2.34: + Sketchpad; v2.11.0: + Media
    for (const n of F.BUILTIN_PROFILE_NAMES) {
      const t = F.builtinTree(n);
      const cmd = F.findTabs(t, "commands"); const chat = F.findTabs(t, "chat");
      assert.deepEqual(cmd.node.panels, ["commands"], `${n}: its own pane`);
      const parent = F.nodeAt(t, cmd.path.slice(0, -1));
      assert.equal(parent.type, "col", `${n}: stacked vertically`);
      assert.equal(parent.children[cmd.index + 1], chat.node, `${n}: directly above the Chat stack`);
      assert.ok(parent.sizes[cmd.index] <= 8, `${n}: a short strip`);
    }
    assert.match(read("web", "index.html"), /<div class="dpanel" data-panel="commands"/);
  });
  test("v1.1 layouts migrate cleanly; re-opening Commands docks it above Chat", () => {
    const v11 = { type: "row", sizes: [30, 70], children: [{ type: "tabs", panels: ["projects"] }, { type: "tabs", panels: ["chat", "diffs"] }] };
    const m = F.migrateLayout({ active: "Mine", profiles: { Mine: v11 } });
    assert.equal(m.active, "Mine"); assert.deepEqual(F.listPanels(m.profiles.Mine), ["threads", "chat", "diffs", "media", "sketch", "plan", "browser"], "v1.2.18: Projects -> Threads; v1.2.22: + Browser; v1.2.24: + Plan; v1.2.34: + Sketchpad; v2.11.0: + Media");
    const r = F.applyLayoutOp(m, { kind: "add", panel: "commands" });
    assert.ok(r.changed);
    const f = F.findTabs(r.tree, "commands"); const parent = F.nodeAt(r.tree, f.path.slice(0, -1));
    assert.equal(parent.type, "col"); assert.deepEqual(parent.children[f.index + 1].panels, ["chat", "diffs", "media", "sketch", "plan", "browser"]);
    assert.ok(parent.sizes[f.index] < 10);
    assert.deepEqual(F.validateTree(r.tree), r.tree);
  });
  test("provider pills set / replace / toggle the leading /x prefix", () => {
    assert.equal(toggleProvider("", "/g"), "/g ");
    assert.equal(toggleProvider("fix the bug", "/o"), "/o fix the bug");
    assert.equal(toggleProvider("/o fix the bug", "/a"), "/a fix the bug", "replace");
    assert.equal(toggleProvider("/a fix the bug", "/a"), "fix the bug", "toggle off");
    assert.equal(toggleProvider("/qwen /high go", "/f"), "/f /high go", "aliases count as providers; effort kept");
    assert.equal(toggleProvider("/path/to/file", "/g"), "/g /path/to/file", "a path is not a shortcut");
  });
  test("effort pills insert / replace / toggle, always after the provider", () => {
    assert.equal(toggleEffort("/g do it", "/high"), "/g /high do it");
    assert.equal(toggleEffort("/g /high do it", "/low"), "/g /low do it");
    assert.equal(toggleEffort("/g /low do it", "/low"), "/g do it");
    assert.equal(toggleEffort("/extra do it", "/extra"), "do it");
    assert.deepEqual(splitLead("  /high /o  text"), { prov: "/o", effort: "/high", rest: "text" });
  });
  test("[context: ] lands at the caret (never inside the prefix) with the caret inside the brackets", () => {
    let r = insertContext("", 0, 0); assert.equal(r.value, "[context: ]"); assert.equal(r.caret, 10);
    r = insertContext("/g fix", 6, 6); assert.equal(r.value, "/g fix [context: ]"); assert.equal(r.value[r.caret], "]");
    r = insertContext("/g fix", 0, 0); assert.equal(r.value, "/g [context: ]fix", "moved past the /g prefix");
    r = insertContext("see log.txt now", 4, 11); assert.equal(r.value, "see [context: log.txt] now", "wraps the selection");
  });
  test("strip markup: provider dots use live provider colors, all pills present", () => {
    const html = commandsHtml((id) => `C(${id})`, { prov: "/n", effort: "/med" });
    for (const [cmd] of PROVIDER_PILLS) assert.ok(html.includes(`data-cmd="${cmd}"`), cmd);
    for (const c of ["/low", "/med", "/high", "/extra"]) assert.ok(html.includes(`data-cmd="${c}"`), c);
    assert.ok(html.includes("[context: …]"));
    assert.ok(html.includes("--cc:C(gclaude)")); assert.ok(html.includes("--cc:C(local)"));
    assert.match(html, /class="cmd on" data-cmd="\/n"/); assert.match(html, /class="cmd eff on" data-cmd="\/med"/);
  });
});

describe("v1.2: Live Usage helpers + instant tooltips", () => {
  test("tooltip text: provider · window pct (delta vs pace) · reset countdown", () => {
    const now = 1_000_000_000_000;
    assert.equal(usageTipText("Claude Opus", "7d", 42.4, 37, now + (2 * 24 + 4) * 3600e3 + 60e3, now), "Claude Opus · 7d 42% (+5 vs 37% pace) · resets in 2d 4h");
    assert.equal(usageTipText("Codex Astra", "5h", 10, 30, null, now), "Codex Astra · 5h 10% (−20 vs 30% pace)");
    assert.equal(usageTipText("Neon", "5h", 10, null, now + 90 * 60e3, now), "Neon · 5h 10% · resets in 1h 30m");
    assert.equal(fmtDelta(5, 5), "±0"); assert.equal(fmtCountdown(0), "now"); assert.equal(fmtCountdown(30e3), "<1m"); assert.equal(fmtCountdown(12 * 60e3), "12m");
  });
  test("tooltip pill is clamped inside the pane on both edges", () => {
    assert.equal(clampTipLeft(5, 100, 300), 4, "left edge");
    assert.equal(clampTipLeft(295, 100, 300), 196, "right edge");
    assert.equal(clampTipLeft(150, 100, 300), 100, "centered");
    assert.equal(clampTipLeft(50, 400, 300), 4, "wider than the pane: pinned left");
  });
  test("elapsed pace fallback + default mode", () => {
    assert.equal(elapsedPace(1000 + 50, 100, 1000), 50);
    assert.equal(elapsedPace(null, 100, 1000), null);
    assert.equal(DEFAULT_USAGE_MODE, "expanded");
  });
  test("static wiring: Minimal / Expand toggle, markers, pace needles, 0 ms tooltips", () => {
    const html = read("web", "index.html"); const css = read("web", "styles.css"); const app = read("web", "app.js"); const uc = read("web", "usage_chart.js");
    for (const s of ['id="uToggle"', 'id="uTrackWk"', 'class="u-track slim" id="uTrackFh"', 'id="uStatus"', 'id="uTip"']) assert.ok(html.includes(s), s);
    for (const s of [".u-marker", ".u-pace", ".u-trail", ".u-track { position: relative; height: 14px", ".u-track.slim { height: 10px; }"]) assert.ok(css.includes(s), s);
    assert.ok(uc.includes('"hmd_usage_mode"'), "persisted in localStorage");
    assert.doesNotMatch(app, /setTimeout\(\(\) => \{\s*tip\.textContent/, "no delayed general tooltip");
    assert.match(css, /\.tooltip \{[^}]*animation: none/);
  });
});

describe("v1.2: responsive collapse + horizontal edge-dock", () => {
  test("paneShape thresholds", () => {
    assert.equal(NARROW_PX, 360); assert.equal(TIGHT_PX, 250);
    assert.deepEqual(paneShape(359, 600), { narrow: true, tight: false, horizontal: false });
    assert.deepEqual(paneShape(180, 600), { narrow: true, tight: true, horizontal: false });
    assert.deepEqual(paneShape(800, 200), { narrow: false, tight: false, horizontal: true });
    assert.equal(paneShape(340, 194).horizontal, true, "340 / 194 = 1.75");
    assert.equal(paneShape(340, 200).horizontal, false, "ratio below 1.75");
    assert.equal(paneShape(900, 211).horizontal, false, "too tall");
    assert.equal(paneShape(339, 100).horizontal, false, "too narrow");
  });
  test("protocol buttons: inline SVG icon + .lbl + data-tip each", () => {
    const html = read("web", "index.html");
    // v1.2.29: the Start / Stop Work timers strip (its own pill + Set / Clear buttons) follows the protocol row
    const proto = html.slice(html.indexOf('data-panel="protocol"'), html.indexOf('id="workTimers"'));
    assert.ok(html.indexOf('id="workTimers"') < html.indexOf('data-panel="bees"'), "timers strip lives in the Protocol & Wave card");
    // v1.2.29: the compact ⏱ timers icon (#wtPill, an emoji glyph + aria-label) closes the protocol row
    const all = proto.match(/<button[^>]*>.*?<\/button>/g);
    assert.equal(all.filter((b) => b.includes('id="wtPill"')).length, 1, "⏱ timers icon on the protocol row");
    const buttons = all.filter((b) => !b.includes('id="wtPill"'));
    assert.equal(buttons.length, 5);
    for (const b of buttons) { assert.match(b, /data-tip="/); assert.match(b, /<svg><use href="#i-/); assert.match(b, /<span class="lbl">/); }
  });
  test("dock engine observes every pane; CSS covers narrow collapse and each horizontal panel", () => {
    const dock = read("web", "flex_dock.js"); const css = read("web", "styles.css");
    assert.ok(dock.includes("new ResizeObserver")); assert.ok(dock.includes("shapeObserver.observe(p)"));
    for (const s of [".dock-pane[data-narrow] .seg { display: contents; }", ".topbar[data-narrow]", ".dock-pane[data-narrow] .pill-btn .lbl", ".dock-pane[data-narrow] .arcade-pick"]) assert.ok(css.includes(s), s);
    for (const p of ["threads"]) assert.ok(css.includes(`.dock-pane[data-orient="horizontal"] .dpanel[data-panel="${p}"]`), p);
    for (const s of ['[data-orient="horizontal"] .m-strip', '[data-orient="horizontal"] .models', '[data-orient="horizontal"] .proto', '[data-orient="horizontal"] .bees', '[data-orient="horizontal"] .u-exp', '[data-orient="horizontal"] .cmds']) assert.ok(css.includes(s), s);
  });
  test("v1.2.3: zero horizontal scrollbars anywhere in styles.css + dynamic protocol button scaling + multi-row model grid", () => {
    const css = read("web", "styles.css");
    assert.doesNotMatch(css, /\boverflow-x\s*:\s*(?:auto|scroll)\b/, "no horizontal scrollbars anywhere");
    assert.match(css, /\.dock-body\.scroll\s*\{[^}]*overflow-y:\s*auto;\s*overflow-x:\s*hidden;/);
    assert.match(css, /\.dpanel\[data-panel="protocol"\]\s*\{[^}]*container-type:\s*inline-size;/);
    assert.match(css, /\.models-grid,\s*\.dock-pane\[data-orient="horizontal"\]\s*\.models-grid\s*\{[^}]*display:\s*grid;[^}]*repeat\(auto-fill/); // v1.2.20: each #models section is the grid
    assert.match(css, /\.dock-pane\[data-orient="horizontal"\]\s*\.bees\s*\{[^}]*repeat\(auto-fit/);
    // Wonky + button fix: centered SVG crosshair inside flex-centered #btnComposerAdd
    const html = read("web", "index.html");
    assert.match(html, /id="btnComposerAdd"[^>]*><svg viewBox="0 0 16 16"/);
    assert.match(css, /#btnComposerAdd\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/);
    // Windows 10 zero-flash guarantee: every non-GUI spawn routes through execHidden / spawnHidden / wrapWithExecHelper
    for (const f of ["hardware.mjs", "metrics.mjs", "keystore.mjs", "runners.mjs"]) {
      const src = read("server", f);
      assert.doesNotMatch(src, /\bexecFile\(/, `${f}: no raw execFile (must use execHidden)`);
      assert.ok(src.includes("execHidden") || src.includes("spawnHidden"), `${f}: uses zero-flash helper`);
    }
    assert.ok(read("src-tauri", "src", "main.rs").includes("--exec-hidden-cmd"), "main.rs supports --exec-hidden-cmd");
    assert.ok(read("server", "subprocess.mjs").includes("--exec-hidden-cmd"), "subprocess.mjs wraps cmd.exe via --exec-hidden-cmd");
  });
  test("no personal absolute paths in shipped code or tests", () => {
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) { const rel = path.join(d, e.name); if (e.isDirectory()) walk(rel); else if (/\.(m?js|css|html)$/.test(e.name)) files.push(rel); } };
    for (const d of ["web", "server", "tests", "scripts"]) walk(d);
    for (const f of files) assert.doesNotMatch(read(f), /[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z]/, f);
  });
});
