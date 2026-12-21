// Visual & surface customizer (client side): turns settings.appearance into live CSS variables / body attributes.
// Divider color + thickness, Solid / Pattern / Custom Image background surface, panel glass transparency + backdrop
// blur + background dimming, per-provider bar colors, font family, density and UI scale.
import { setProviderColors, withToken } from "./api.js";

export const DEFAULT_APPEARANCE = Object.freeze({
  dividerColor: "#3c4043", dividerWidth: 1, surface: "solid", pattern: "hex", panelAlpha: 100, panelBlur: 0, bgDim: 0,
  providerColors: Object.freeze({}), font: "system", density: "balanced", scale: 100, season: "off", bgImage: null,
  bgScope: "app", windowEffect: "none", edgeBorders: false, edgeBorderColor: "", bgColor: "",
  cliIcons: Object.freeze({}), // v1.2.4: custom chat icons per CLI (data:image URLs, validated by the server too)
  chatBackdrop: true, chatBackdropOpacity: 55, chatBackdropFeather: 40, chatBackdropWidth: 0, // v1.2.34: feathered reading column behind the chat text
});
/** v1.2.34: reading column darkness 0..1 for --chat-scrim-a (null = off). */
export const chatBackdropAlpha = (a) => (a && a.chatBackdrop !== false && Number(a.chatBackdropOpacity) > 0 ? Math.min(100, Number(a.chatBackdropOpacity)) / 100 : null);
export const SOLID_BG_PRESETS = Object.freeze([
  Object.freeze(["", "Theme Default", ""]),
  Object.freeze(["#111318", "Obsidian", "#111318"]),
  Object.freeze(["#17191f", "Carbon", "#17191f"]),
  Object.freeze(["#0f172a", "Midnight", "#0f172a"]),
  Object.freeze(["#1e293b", "Slate", "#1e293b"]),
  Object.freeze(["#1c1714", "Espresso", "#1c1714"]),
  Object.freeze(["#0f1f1a", "Forest", "#0f1f1a"]),
  Object.freeze(["#1d1424", "Plum", "#1d1424"]),
  Object.freeze(["#f4f5f7", "Chalk", "#f4f5f7"]),
]);
export const PATTERN_LABELS = Object.freeze({
  none: "None", hex: "Hex Grid", dots: "Dot Matrix", carbon: "Carbon Weave", topo: "Topographic",
  circuit: "Circuit", grid: "Blueprint Grid", diagonal: "Diagonal Lines", honeyfine: "Fine Honeycomb", waves: "Waves", stars: "Starfield",
});
export const BG_SCOPE_LABELS = Object.freeze({ app: "Whole app", chat: "Chat only" });
export const WINDOW_EFFECT_LABELS = Object.freeze({ none: "None (solid)", mica: "Mica (Windows 11)", acrylic: "Acrylic (Windows 11)" });
export const FONT_LABELS = Object.freeze({ system: "System UI", inter: "Inter / Segoe UI", mono: "JetBrains Mono / Consolas" });
export const DENSITY_LABELS = Object.freeze({ compact: "Compact", balanced: "Balanced", cozy: "Cozy" });
// v2.2.2 SET-05: the customizable provider keys + their default colors come from server/providers_meta.mjs via /api/state
// (setProviderMeta() in web/api.js fills these live maps); re-exported here for the Settings › Appearance pickers.
export { PROVIDER_COLOR_KEYS, DEFAULT_PROVIDER_COLORS } from "./api.js";

const LEGACY_DIVIDER_DEFAULTS = ["#262a33"]; // v1.1 default divider: follows the current theme default
export const withDefaults = (a) => {
  const out = { ...DEFAULT_APPEARANCE, ...(a || {}), providerColors: { ...((a && a.providerColors) || {}) }, cliIcons: { ...((a && a.cliIcons) || {}) } };
  if (typeof out.dividerColor === "string" && LEGACY_DIVIDER_DEFAULTS.includes(out.dividerColor.toLowerCase())) out.dividerColor = DEFAULT_APPEARANCE.dividerColor;
  return out;
};

/** Apply an appearance object to the document (idempotent, cheap: only CSS custom properties + data attributes). */
export function applyAppearance(input, doc = document) {
  const a = withDefaults(input);
  const root = doc.documentElement.style; const b = doc.body;
  // Divider: the default follows the color theme (--line); a picked color overrides it everywhere.
  if (a.dividerColor && a.dividerColor.toLowerCase() !== DEFAULT_APPEARANCE.dividerColor) root.setProperty("--divider-custom", a.dividerColor); else root.removeProperty("--divider-custom");
  root.setProperty("--divider-w", `${a.dividerWidth}px`);
  root.setProperty("--panel-alpha", String(a.panelAlpha / 100));
  root.setProperty("--panel-alpha-pct", `${a.panelAlpha}%`);
  root.setProperty("--panel-blur", `${a.panelBlur}px`);
  root.setProperty("--bg-dim", String(a.bgDim / 100));
  root.setProperty("--ui-scale", String(a.scale / 100));
  const hasImage = a.surface === "image" && a.bgImage;
  b.dataset.surface = hasImage ? "image" : a.surface === "pattern" ? "pattern" : "solid";
  b.dataset.pattern = a.pattern;
  b.dataset.font = a.font;
  b.dataset.density = a.density;
  b.classList.toggle("glass", a.panelAlpha < 100 || a.panelBlur > 0 || b.dataset.surface !== "solid");
  b.dataset.bgScope = a.bgScope === "chat" ? "chat" : "app";
  b.dataset.winEffect = a.windowEffect || "none";
  b.classList.toggle("edge-borders", Boolean(a.edgeBorders));
  if (a.edgeBorderColor) root.setProperty("--edge-border", a.edgeBorderColor); else root.removeProperty("--edge-border");
  if (a.bgColor) { root.setProperty("--bg-solid", a.bgColor); b.dataset.bgSolid = "1"; }
  else { root.removeProperty("--bg-solid"); delete b.dataset.bgSolid; }
  const scrim = chatBackdropAlpha(a); // v1.2.34 feathered reading column (live; sized by chat_backdrop.js)
  b.classList.toggle("chat-backdrop", scrim != null);
  if (scrim != null) root.setProperty("--chat-scrim-a", String(scrim)); else root.removeProperty("--chat-scrim-a");
  // the image is a CSS variable so the "Chat only" scope can paint it behind the chat pane instead of the whole app
  if (hasImage) root.setProperty("--bg-img", `url("${withToken(`/api/appearance/background?v=${encodeURIComponent(a.bgImage.version)}`)}")`); else root.removeProperty("--bg-img");
  const bg = doc.getElementById("appBg");
  if (bg) bg.style.backgroundImage = "";
  setProviderColors(a.providerColors);
  doc.defaultView?.dispatchEvent?.(new Event("hmd:appearance")); // chat_backdrop.js re-measures (edge softness / width)
  return a;
}
