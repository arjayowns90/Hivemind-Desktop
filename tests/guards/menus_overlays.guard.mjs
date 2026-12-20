// Mechanism: Menus & Overlays — menus, popovers, toasts and in-window chrome stay in the one host DOM
// (docs/DESIGN_RULES.md MNU-01, MNU-02, MNU-04..MNU-06).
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
  return out;
}
