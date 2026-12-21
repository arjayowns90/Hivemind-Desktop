// Mechanism: Menus & Overlays — menus, popovers, toasts and in-window chrome stay in the one host DOM
// (docs/DESIGN_RULES.md MNU-01, MNU-02, MNU-04..MNU-06, MNU-08, MNU-09).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verdict } from "./_scan.mjs";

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
  ],
};

/** Selectors airspace must watch so the native Browser page yields to every menu / modal. */
export const AIRSPACE_MENU_SELECTORS = Object.freeze([".ctx-menu", ".menu", "[role='menu']", ".composer-menu", ".context-pop", ".br-pop"]);
export const AIRSPACE_MODAL_SELECTORS = Object.freeze(["#modalBack", "dialog[open]", "#lightbox"]);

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
  return out;
}
