// Mechanism: Menus & Overlays — menus, popovers, toasts and in-window chrome stay in the one host DOM
// (docs/DESIGN_RULES.md MNU-01, MNU-02, MNU-04..MNU-12).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "menus_overlays",
  mechanism: "Menus & Overlays",
  rules: [
    "menus_overlays:no-native-popup-menu",
    "menus_overlays:airspace-covers-overlays",
    "menus_overlays:toast-over-page-compact",
    "menus_overlays:solo-stage-no-header",
    "menus_overlays:browser-bar-geometry",
    "menus_overlays:no-resting-scrollbars",
    "menus_overlays:no-visible-drag-grips",
    "menus_overlays:popovers-mirror-or-inflow",
    "menus_overlays:modal-back-one-owner",
    "menus_overlays:opened-panel-view-shows",
    "menus_overlays:tooltip-contained",
  ],
};

/** Selectors airspace must still watch (safety net for flat menus that could not be mirrored) + every modal. */
export const AIRSPACE_MENU_SELECTORS = Object.freeze([".ctx-menu", ".menu", "[role='menu']"]);
/** MNU-07: popovers that are in-flow / clamped / relocated / mirrored — never an airspace freeze reason. */
export const NEVER_FREEZE_POPOVERS = Object.freeze([".br-find", ".br-drawer", ".br-omnibox", ".br-pop", ".br-more-pop", ".composer-menu", ".slash-pop", ".context-pop", "[role='listbox']", ".upd-card", ".ts-card", ".lens-pill"]);
/** MNU-07: Browser popovers that must stay in-flow rows / columns. */
export const IN_FLOW_BROWSER = Object.freeze([".br-find", ".br-drawer", ".br-omnibox", ".br-pop"]);
export const AIRSPACE_MODAL_SELECTORS = Object.freeze(["#modalBack", ".modal-overlay", "dialog[open]", "#lightbox"]);

const constString = (src, name) => new RegExp(`const ${name} = "([^"]*)"`).exec(src)?.[1] ?? null;

export async function run(ctx) {
  const out = [];

  const native = [];
  for (const { rel } of ctx.list({ under: "src-tauri/src", ext: ".rs" })) {
    const code = ctx.rust(rel);
    if (/\bTrackPopupMenu(?:Ex)?\b|\bCreatePopupMenu\b/.test(code)) native.push(`${rel}: native Win32 popup menu`);
    if (/\.popup_menu\w*\s*\(|\.popup\(\s*(?:window|win|app|&)/.test(code)) native.push(`${rel}: Tauri native popup menu over a WebView2`);
  }
  if (ctx.has("src-tauri/src/popup_menu.rs")) native.push("src-tauri/src/popup_menu.rs: must not exist");
  if (!/export function createContextMenu\(/.test(ctx.text("web/context_menu.js") || "")) native.push("web/context_menu.js: DOM menu engine createContextMenu() missing");
  out.push(verdict("menus_overlays:no-native-popup-menu", native));

  const air = ctx.text("web/airspace.js") || "";
  const menu = constString(air, "MENU");
  const modal = constString(air, "MODAL");
  const cover = [];
  if (menu == null || modal == null) cover.push("web/airspace.js: MENU / MODAL selector constants not found");
  else {
    for (const s of AIRSPACE_MENU_SELECTORS) if (!menu.includes(s)) cover.push(`web/airspace.js: MENU must watch ${s}`);
    for (const s of AIRSPACE_MODAL_SELECTORS) if (!modal.includes(s)) cover.push(`web/airspace.js: MODAL must watch ${s}`);
  }
  out.push(verdict("menus_overlays:airspace-covers-overlays", cover));

  const css = ctx.text("web/styles.css") || "";
  const api = ctx.text("web/api.js") || "";
  const toast = [];
  if (!/\.toast\.over-page\s*\{[^}]*bottom:\s*auto\s*!important/.test(css)) toast.push("web/styles.css: .toast.over-page must force bottom: auto !important");
  if (!/el\.style\.bottom\s*=\s*""/.test(api)) toast.push("web/api.js: toast() must clear the inline bottom when over-page");
  out.push(verdict("menus_overlays:toast-over-page-compact", toast));

  out.push(verdict("menus_overlays:solo-stage-no-header",
    /\.dock-pane\[data-stage="solo"\]\s*>\s*\.dock-head\s*\{[^}]*display:\s*none/.test(css) ? [] : ["web/styles.css: .dock-pane[data-stage=\"solo\"] > .dock-head must be display: none"]));

  const bar = [];
  if (!/\.br-edge-top[^{]*\{[^}]*height:\s*var\(--br-edge-size,\s*36px\)/.test(css)) bar.push("web/styles.css: horizontal Browser bar rows must stay 36px (var(--br-edge-size, 36px))");
  if (!ctx.text("web/browser_bar_layout.js")) bar.push("web/browser_bar_layout.js: missing");
  else {
    try {
      const m = await import(pathToFileURL(path.join(ctx.root, "web", "browser_bar_layout.js")).href);
      let s = m.pushEdgeDock([], "browser-top");
      s = m.pushEdgeDock(s, "page-top");
      s = m.pushEdgeDock(s, "browser-top"); // re-docking moves it to the top of the stack
      const first = m.popEdgeDock(s);
      const second = m.popEdgeDock(first.stack);
      if (first.item !== "browser-top" || second.item !== "page-top" || m.removeEdgeDock(s, "page-top").join() !== "browser-top") bar.push("web/browser_bar_layout.js: edge-dock stack must restore in strict LIFO order");
    } catch (e) { bar.push(`web/browser_bar_layout.js: LIFO helpers failed: ${e?.message || e}`); }
  }
  if (!/Strict LIFO/i.test(ctx.text("web/flex_dock.js") || "")) bar.push("web/flex_dock.js: docked panels must restore in strict LIFO order");
  out.push(verdict("menus_overlays:browser-bar-geometry", bar));

  // MNU-08: no bare two-axis / horizontal overflow scrolling, and no resting or hover scrollbars in the dock
  const sb = [];
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " ")); // comments never count
  const lineOf = (i) => plain.slice(0, i).split("\n").length;
  for (const m of plain.matchAll(/(?<![-\w])overflow\s*:\s*(?:auto|scroll)\b/g)) sb.push(`web/styles.css:${lineOf(m.index)}: bare "overflow: auto|scroll" (use overflow-y: auto; overflow-x: hidden)`);
  for (const m of plain.matchAll(/(?<![-\w])overflow-x\s*:\s*(?:auto|scroll)\b/g)) sb.push(`web/styles.css:${lineOf(m.index)}: horizontal "overflow-x: auto|scroll" paints a horizontal scrollbar`);
  if (/:not\(:hover\)[^{]*\{[^}]*scrollbar-width:\s*none/.test(plain)) sb.push("web/styles.css: scrollbar-width: none must not depend on :not(:hover) (scrollbars may never appear on hover)");
  const hidden = new Set();
  for (const m of plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/scrollbar-width:\s*none/.test(m[2])) for (const s of m[1].split(",")) hidden.add(s.trim().replace(/\s+/g, " "));
  }
  for (const sel of [".dock-body.scroll", ".dpanel[data-panel=\"bees\"] .bz-sec", ".sp-body"]) {
    if (!hidden.has(sel)) sb.push(`web/styles.css: ${sel} must set scrollbar-width: none`);
  }
  const sp = ctx.text("web/side_preview.js") || "";
  if (!/function panHost\(/.test(sp) || !/function panBy\(/.test(sp) || !/addEventListener\("pointermove"/.test(sp)) sb.push("web/side_preview.js: zoomed images must pan via panHost() / panBy() drag + wheel (no scrollbar)");
  out.push(verdict("menus_overlays:no-resting-scrollbars", sb));

  // MNU-09: no visible ⋮⋮ grips on the five drag strips; their empty space drags them instead
  const grips = [];
  const GRIP_FILES = ["web/browser_panel.js", "web/browser_strip.js", "web/flex_dock.js", "web/quick_launch.js", "web/index.html", "web/hold_move.js", "web/styles.css"];
  for (const rel of GRIP_FILES) {
    const t = ctx.text(rel) || "";
    const m = /\b(?:br-strip-grip|dock-box-grip|ql-grip|cmd-grip)\b/.exec(t);
    if (m) grips.push(`${rel}: removed drag grip class "${m[0]}" is back`);
    if (/>\s*⋮⋮\s*<|textContent\s*=\s*["'`]⋮⋮/.test(t)) grips.push(`${rel}: renders a visible ⋮⋮ grip`);
  }
  const fd = ctx.text("web/flex_dock.js") || "";
  if (!/closest\("\[data-drag-space\]"\)/.test(fd) || !/head\.dataset\.dragSpace\s*=/.test(fd)) grips.push("web/flex_dock.js: [data-drag-space] strips (Commands row, fixed-height box heads) must start a panel drag from empty space");
  if (!/id="cmdDock"[^>]*data-drag-space="commands"/.test(ctx.text("web/index.html") || "")) grips.push("web/index.html: #cmdDock must carry data-drag-space=\"commands\"");
  if (!/function wireStripDockDrag\(/.test(ctx.text("web/browser_panel.js") || "")) grips.push("web/browser_panel.js: Tabs / Address strips must drag from empty space (wireStripDockDrag)");
  if (!/bar\.addEventListener\("pointerdown"/.test(ctx.text("web/quick_launch.js") || "")) grips.push("web/quick_launch.js: the Quick Launch bar must drag from its empty space");
  out.push(verdict("menus_overlays:no-visible-drag-grips", grips));

  // MNU-07: popovers mirror, clamp or stay in-flow — never dodge sideways, never freeze a playing Browser video
  const pop = [];
  const app = ctx.text("web/app.js") || "";
  if (/dodgeTopMenuFromBrowser/.test(app)) pop.push("web/app.js: dodgeTopMenuFromBrowser is back (top menus must mirror, not dodge)");
  if (/clampAvoidRect/.test(ctx.text("web/context_menu.js") || "")) pop.push("web/context_menu.js: dead clampAvoidRect is back");
  if (!/function mirrorTopMenu\(/.test(app) || !/ctxMenu\.open\(items/.test(app)) pop.push("web/app.js: top-bar menus over a live page must open through mirrorTopMenu() -> ctxMenu.open()");
  if ((app.match(/(?<!function )mirrorTopMenu\(m,/g) || []).length < 2) pop.push("web/app.js: both the Project and Layout menus must go through mirrorTopMenu()");
  const freezeLists = [menu || ""];
  for (const m of air.matchAll(/const (?:NOTICE|MENU\w*) = "([^"]*)"/g)) freezeLists.push(m[1]);
  for (const list of freezeLists) for (const s of NEVER_FREEZE_POPOVERS) if (list.includes(s)) pop.push(`web/airspace.js: ${s} must not be a freeze reason (it is in-flow, clamped, relocated or mirrored)`);
  const plainCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const s of IN_FLOW_BROWSER) {
    const rule = new RegExp(`(?:^|\\n)\\${s} \\{([^}]*)\\}`).exec(plainCss)?.[1];
    if (rule == null) { pop.push(`web/styles.css: base ${s} { … } rule missing`); continue; }
    if (/position:\s*(?:absolute|fixed)/.test(rule)) pop.push(`web/styles.css: ${s} must stay in-flow (no position: absolute|fixed)`);
    if (!/transition:\s*none/.test(rule)) pop.push(`web/styles.css: ${s} must set transition: none (GPU-10)`);
  }
  const bp = ctx.text("web/browser_panel.js") || "";
  const at = (s) => bp.indexOf(s);
  const center = at('<div class="br-center">'); const stageAt = at('<div class="br-stage"'); const rightSplit = at('data-br-edge-split="right"');
  for (const s of ["br-omnibox", "br-find", "br-pop"]) {
    const i = at(`<div class="${s}"`);
    if (!(center >= 0 && i > center && i < stageAt)) pop.push(`web/browser_panel.js: .${s} must be an in-flow row inside .br-center above the stage`);
  }
  const drawerAt = at('<div class="br-drawer"');
  if (!(drawerAt > stageAt && drawerAt < rightSplit)) pop.push("web/browser_panel.js: .br-drawer must be an in-flow column of .br-mid beside the stage");
  if (!/export function availableRoomAbove\(/.test(ctx.text("web/popover_room.js") || "") || !/watchPopoverRoom\(/.test(app)) pop.push("web/popover_room.js: composer / slash / context popovers must clamp inside the Chat pane (watchPopoverRoom)");
  for (const s of [".slash-pop {", ".composer-menu {", ".context-pop {"]) {
    const i = plainCss.indexOf(`\n${s}`);
    if (i < 0 || !/var\(--pop-room/.test(plainCss.slice(i, plainCss.indexOf("}", i)))) pop.push(`web/styles.css: ${s.slice(0, -2)} max-height must fold in var(--pop-room)`);
  }
  if (!/createTopNoticeDock\(/.test(app) || !/id="tbNotices"/.test(ctx.text("web/index.html") || "")) pop.push("web/top_notices.js: the update card / lens pill must move into #tbNotices while the Browser is visible");
  if (!/routeWheel:/.test(app) || !/nativeLensStep\(/.test(bp)) pop.push("web/app.js: Left Alt+Wheel over the Browser must drive native browser_native_lens_zoom (no 'lens' freeze)");
  out.push(verdict("menus_overlays:popovers-mirror-or-inflow", pop));

  // MNU-10 (v2.6.1): one owner of #modalBack at a time; bar handlers only take clicks from inside their bar
  const own = [];
  const setJs = ctx.text("web/settings_modal.js") || ""; const setup = ctx.text("web/studio_setup.js") || ""; const hive = ctx.text("web/studio_hive_view.js") || "";
  if (!/else dismissActiveModal\(\);/.test(app)) own.push("web/app.js: modal() must end the dialog it replaces (dismissActiveModal)");
  if (!/dismissOpen: \(\) => dismissActiveModal\(\)/.test(app) || !/^\s+dismissOpen\(\);/m.test(ctx.text("web/chat_import_modal.js") || "")) own.push("web/app.js: Import chats must end the open dialog before it takes #modalBack");
  if (!/dismissHosted: \(\) => dismissHostedModal\(\)/.test(app) || (setJs.match(/^\s+dismissHosted\(\);/gm) || []).length < 2) own.push("web/settings_modal.js: Settings must call dismissHosted() when it opens and closes");
  if (!/session\.live\(\)/.test(setup) || !/live: \(\) => el\.isConnected && !back\.hidden/.test(setup)) own.push("web/studio_setup.js: a stale session (element gone) must never be reused");
  const wizard = ctx.text("web/project_wizard.js") || "";
  if (!/session\.live\(\)/.test(wizard) || !/live: \(\) => el\.isConnected && !back\.hidden/.test(wizard) || !/= modal\(`<div class="modal pw"/.test(wizard) || !/onDismiss: \(\) => end\(\)/.test(wizard)) own.push("web/project_wizard.js: open through modal(), end the session on dismiss and never reuse a stale one");
  for (const [rel, src] of [["web/studio_setup.js", setup], ["web/project_wizard.js", wizard]]) if (!/if \(e\.key !== "Escape" \|\| e\.defaultPrevented \|\| overlayAbove\(el\) \|\| !el\.isConnected\) return;/.test(src)) own.push(`${rel}: Escape may only give way to a dialog above its own one (overlayAbove), or opened over Settings it drops unsaved input`);
  if (!/return el && bar\.contains\(el\) \? el : null/.test(hive)) own.push("web/studio_hive_view.js: the bar's click handler must ignore closest() matches outside the bar");
  for (const { rel } of ctx.list({ under: "web", ext: ".js" })) if (!["web/app.js", "web/settings_modal.js", "web/chat_import_modal.js"].includes(rel) && /(?:getElementById\("modalBack"\)|\$\("#modalBack"\))\.innerHTML\s*=/.test(ctx.text(rel) || "")) own.push(`${rel}: open dialogs through modal(), never by writing #modalBack`);
  if (/getElementById|["'`]#?modalBack/.test(ctx.text("web/methods_upgrade.js") || "") || !/openAuditUpgradeModal\?\.\(\{[^\n]*\bmodal, api,/.test(setup)) own.push("web/methods_upgrade.js: opens above Studio Setup through modal(html, { overlay: true }), never in #modalBack");
  out.push(verdict("menus_overlays:modal-back-one-owner", own));

  // MNU-11 (v2.6.1): an opened Ledger always shows
  const led = []; const bridge = ctx.text("web/v2_ui_bridge.js") || "";
  if (!/host\.hidden = !st\.open;/.test(bridge)) led.push("web/v2_ui_bridge.js: the Ledger host may only be hidden while it is closed");
  if (!/o\.onToggle\?\.\(st\.open\)/.test(bridge) || !/dockDensity\?\.refresh\("charts"\)/.test(app)) led.push("web/app.js: opening / closing the Ledger must re-pick the density (onToggle -> dockDensity.refresh)");
  if (!/dataset\.ledgerOpen\)[^\n]*return \["normal", "compact"\]/.test(app)) led.push("web/app.js: no ultrathin LIVE USAGE while the Ledger is open");
  if (!/\[data-ledger-open="1"\]\) \{ overflow-x: hidden !important; overflow-y: auto !important; \}/.test(plainCss) || !/\[data-ledger-open="1"\] :is\(\.u-exp, \.u-min\) \{ display: none !important; \}/.test(plainCss)) led.push("web/styles.css: an open Ledger must replace the bars and scroll in the pane body");
  if (!/\[data-density\]\[data-dd-scroll\]\) \{ overflow-x: hidden !important; overflow-y: auto !important; \}/.test(plainCss)) led.push("web/styles.css: data-dd-scroll (nothing fits) must let the pane body scroll up / down");
  out.push(verdict("menus_overlays:opened-panel-view-shows", led));

  // MNU-12 (v2.10.3): tooltip text stays in its box, the box stays in the window
  const tt = [];
  for (const s of [".tooltip {", ".u-tip {"]) {
    const i = plainCss.indexOf(`\n${s}`); const rule = i < 0 ? "" : plainCss.slice(i, plainCss.indexOf("}", i));
    for (const want of [/[^-]width:\s*max-content/, /max-width:/, /overflow-wrap:\s*anywhere/]) if (!want.test(rule)) tt.push(`web/styles.css: ${s.slice(0, -2)} must match ${want}`);
    if (!/overflow:\s*hidden/.test(rule)) tt.push(`web/styles.css: ${s.slice(0, -2)} must cut text that is taller than its room`);
  }
  if (!/\n\.tooltip\.tip-pill \{[^}]*max-width: min\(240px, calc\(100vw - 16px\)\);/.test(plainCss)) tt.push("web/styles.css: the slim tooltip must never be wider than the window");
  const showAt = app.indexOf("const show = (el) => {"); const show = showAt < 0 ? "" : app.slice(showAt, app.indexOf('document.addEventListener("pointerover"', showAt));
  const limit = show.indexOf("tip.style.maxHeight = `"); const measured = show.indexOf("const tr = tip.getBoundingClientRect()");
  if (!(limit > 0 && measured > limit)) tt.push("web/app.js: the tooltip must be measured after its height limit is set");
  if (!/x = Math\.max\(0, Math\.min\(window\.innerWidth - tr\.width, x\)\);/.test(show) || !/y = Math\.max\(minTop, Math\.min\(window\.innerHeight - tr\.height, y\)\);/.test(show)) tt.push("web/app.js: the tooltip must be clamped on all four sides last");
  if (!/room >= 24 \* z \? room : Math\.max\(24 \* z, window\.innerHeight - 16 \* z\)/.test(show)) tt.push("web/app.js: a tooltip of a very tall control must be cut at the window's height");
  const { placeTipY } = await import(pathToFileURL(path.join(ctx.root, "web/usage_chart.js")).href);
  for (const [top, tipH, hi] of [[60, 40, 200], [4, 40, 200], [30, 90, 100], [10, 400, 50], [0, 60, 12]]) { const p = placeTipY({ top, bottom: top + 14, tipH, hi }); if (p.top < 0 || p.top + (p.maxH || tipH) > hi + 1) tt.push(`web/usage_chart.js: placeTipY() leaves the pane for ${JSON.stringify({ top, tipH, hi })}`); }
  const usage = stripJsComments(ctx.text("web/usage_chart.js") || "");
  if (!/const spot = placeTipY\(\{/.test(usage) || !/if \(spot\.maxH\) tip\.style\.maxHeight = /.test(usage)) tt.push("web/usage_chart.js: the Live Usage tooltip must be placed and cut by placeTipY()");
  out.push(verdict("menus_overlays:tooltip-contained", tt));
  return out;
}
