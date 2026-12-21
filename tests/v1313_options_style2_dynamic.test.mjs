// v1.3.13 Options Style 2 Redesign: 3-level indented left tree (Appearance › Backgrounds › ...),
// Grouped Minimalist Cards, unified right-aligned controls, Solid background colors, and strict
// context-sensitive visibility ("only valid options shown") across every Options tab.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { normalizeAppearance, DEFAULT_APPEARANCE } from "../server/appearance.mjs";
import { normalizeUpdateSettings } from "../server/updater.mjs";
import { SOLID_BG_PRESETS, applyAppearance } from "../web/customizer.js";
import { createBackgrounds } from "../web/bg_slideshow.js";
import { OPTIONS_TREE, findOptionsLeaf, scoutRoutingHtml, coordinatorRoutingHtml } from "../web/settings_modal.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

describe("v1.3.13 Options Style 2 + Context-Sensitive Visibility", () => {
  test("server & client support bgColor solid presets cleanly", () => {
    assert.equal(DEFAULT_APPEARANCE.bgColor, "");
    assert.equal(normalizeAppearance({ bgColor: "#111318" }).bgColor, "#111318");
    assert.equal(normalizeAppearance({ bgColor: "" }).bgColor, "");
    assert.throws(() => normalizeAppearance({ bgColor: "not-a-hex" }), /bgColor/);
    assert.ok(SOLID_BG_PRESETS.length >= 8, "curated solid color presets exist");

    const props = new Map();
    const doc = {
      documentElement: { style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) } },
      body: { dataset: {}, classList: { toggle() {} } },
      getElementById: () => null,
      defaultView: null,
    };
    applyAppearance({ surface: "solid", bgColor: "#0f172a" }, doc);
    assert.equal(props.get("--bg-solid"), "#0f172a");
    assert.equal(doc.body.dataset.bgSolid, "1");
    applyAppearance({ surface: "solid", bgColor: "" }, doc);
    assert.equal(props.has("--bg-solid"), false);
    assert.equal(doc.body.dataset.bgSolid, undefined);
  });

  test("Backgrounds settingsHtml hides irrelevant panels per active mode", () => {
    const bgSolid = createBackgrounds({ doc: {}, getSettings: () => ({ bgMode: "none" }), getAppearance: () => ({ surface: "solid" }) });
    const hSolid = bgSolid.settingsHtml();
    assert.match(hSolid, /data-bg-slot="solid"(?! hidden)/);
    assert.match(hSolid, /data-bg-slot="pattern" hidden/);
    assert.match(hSolid, /data-bg-slot="image" hidden/);
    assert.match(hSolid, /data-bgs-panel="slideshow" hidden/);
    assert.match(hSolid, /data-bgs-timing hidden/);
    assert.match(hSolid, /data-bgs-display hidden/);

    const bgImg = createBackgrounds({
      doc: {},
      getSettings: () => ({ bgMode: "image", bgSlideshow: { animation: "none" } }),
      getAppearance: () => ({ surface: "image", bgImage: { ext: "png", version: 1 } }),
    });
    const hImg = bgImg.settingsHtml();
    assert.match(hImg, /data-bg-slot="image"(?! hidden)/);
    assert.match(hImg, /data-bg-slot="pattern" hidden/);
    assert.match(hImg, /data-bg-slot="solid" hidden/);
    assert.match(hImg, /data-bgs-timing hidden/);
    // v1.3.28: Pan speed stays visible (disabled + dimmed) under Image animation when the animation is none
    assert.match(hImg, /class="field bgs-pan-off" data-bgs-pan-wrap title=/, "Pan speed visible but dimmed when animation is none");
    assert.match(hImg, /data-bgs-anim-sec [^>]*disabled>/, "Pan speed slider disabled when animation is none");
  });

  test("Routing HTML hides Fast Coordinator and Scout pickers when their toggle is OFF", () => {
    assert.match(coordinatorRoutingHtml({ fastCoordinatorEnabled: false }, []), /class="scout-pick" hidden/);
    assert.doesNotMatch(coordinatorRoutingHtml({ fastCoordinatorEnabled: true }, []), /class="scout-pick" hidden/);
    assert.match(scoutRoutingHtml({ autoDelegateReads: false }, []), /class="scout-pick" hidden/);
    assert.doesNotMatch(scoutRoutingHtml({ autoDelegateReads: true }, []), /class="scout-pick" hidden/);
  });

  test("balanced 3-level tree splits all tall screens under Subcategories with zero top-level orphans", () => {
    assert.ok(OPTIONS_TREE.every((n) => Array.isArray(n.children) && n.children.length > 0), "every top-level item is a Category");
    const app = OPTIONS_TREE.find((x) => x.id === "cat_appearance");
    assert.deepEqual(app.children.map((x) => x.label), ["Theme & Colors", "Chrome & Reading", "Backgrounds", "AI Head"]);
    assert.ok(app.children.filter((x) => Array.isArray(x.children)).every((x) => x.children.length >= 3), "every Appearance subcategory expands into focused Pages");
    const gen = OPTIONS_TREE.find((x) => x.id === "cat_general");
    assert.ok(gen.children.find((x) => x.id === "sub_window")?.children?.length === 4, "Window & Startup splits into 4 focused Pages (v2.3: + Chat Links)");
    const lay = OPTIONS_TREE.find((x) => x.id === "cat_layout");
    assert.ok(lay.children.find((x) => x.id === "sub_docking")?.children?.length === 3, "Profiles & Docking splits into 3 focused Pages");
    assert.equal(OPTIONS_TREE.some((x) => x.id === "cat_backgrounds"), false, "Backgrounds is not a top-level header");

    const globalMeta = findOptionsLeaf("appearance::bg_global");
    assert.deepEqual(globalMeta.path.map((x) => x.label), ["Appearance", "Backgrounds"]);
    const styleMeta = findOptionsLeaf("appearance::style");
    assert.deepEqual(styleMeta.path.map((x) => x.label), ["Appearance", "Theme & Colors"]);
    const dockMeta = findOptionsLeaf("layout::docking");
    assert.deepEqual(dockMeta.path.map((x) => x.label), ["Layout & Sidebars", "Profiles & Docking"]);

    const sm = read("web", "settings_modal.js");
    // Indented left-side disclosure arrow before label + nested opt-branch depths + accordion auto-close
    assert.match(sm, /<span class="opt-chev" aria-hidden="true">\$\{openCat \? "⌄" : "›"\}<\/span><span>\$\{esc\(node\.label\)\}<\/span>/);
    assert.match(sm, /expandedCats\.clear\(\);/);
    // Dynamic visibility gates across tabs
    assert.ok(sm.includes("validWinEffect = activeBgMode === \"none\" && a.surface === \"solid\" && !a.bgColor"), "Window Effect hidden when solid color or wallpaper active");
    assert.ok(sm.includes("data-edge-color-row"), "Border color gated by Edge borders");
    assert.ok(sm.includes("data-backdrop-sliders"), "Chat Reading Backdrop sliders gated by toggle");
    assert.ok(sm.includes("data-lmargin-row") && sm.includes("data-aspect-profiles-sec"), "Auto-switch damping & aspect profiles gated by toggle");
    assert.ok(sm.includes("syncVoiceVisibility"), "Voice controls gated by selected engine and input mode");
    assert.ok(sm.includes("data-opt-search"), "Search box permanently in Options header");
  });

  test("Discord-style splash auto-update gate runs BEFORE main window opens, with an Options disable toggle", () => {
    assert.deepEqual(normalizeUpdateSettings({ autoInstallOnLaunch: false }), { check: true, repo: "", autoInstallOnLaunch: false });
    assert.deepEqual(normalizeUpdateSettings({ autoInstallOnLaunch: true }, { check: true, repo: "", autoInstallOnLaunch: false }), { check: true, repo: "" });
    assert.throws(() => normalizeUpdateSettings({ autoInstallOnLaunch: "no" }), /true or false/);

    const srv = read("server", "index.mjs");
    const rs = read("src-tauri", "src", "lib.rs");
    const app = read("web", "app.js");
    const sm = read("web", "settings_modal.js");
    assert.match(srv, /GET" && p === "\/api\/updates\/boot-status"/, "server exposes /api/updates/boot-status splash gate");
    assert.match(srv, /setImmediate\(runUpdatePoll\);/, "server kicks off background check at boot without killing an open window");
    assert.match(srv, /event: update_progress\\ndata:/, "SSE replays in-flight update progress on connect");
    // v1.3.30: the gate lives in update_gate(); boot() runs it right after the backend is healthy, before `main` exists.
    const bootBody = rs.slice(rs.indexOf("fn boot(app: AppHandle)"));
    const gateIdx = bootBody.indexOf("update_gate(&app, port, &token, &mut path)");
    const mainIdx = bootBody.indexOf('let Some(mut cfg) = app.config().app.windows.iter().find(|w| w.label == "main")');
    assert.ok(gateIdx > 0 && mainIdx > gateIdx, "Rust splash update gate runs BEFORE creating main window");
    assert.ok(rs.includes("boot_update_status(port, token)"), "update_gate asks the server's boot-status");
    assert.match(rs, /"restarting" => \{[\s\S]*?kill_backend\(app\);\s*app\.exit\(0\);\s*return Gate::Exited;/, "Rust exits cleanly without opening main when a legacy update helper is waiting");
    assert.doesNotMatch(app, /setTimeout\(\(\) => checkUpdates\(\), 5000\)/, "client checks updates immediately on boot");
    assert.ok(sm.includes("data-upd-no-autoinstall"), "Options has Disable auto-update on launch toggle");
    assert.ok(sm.includes("data-upd-autoinstall-row"), "Auto-update toggle hides when automatic updates are disabled");
  });
});
