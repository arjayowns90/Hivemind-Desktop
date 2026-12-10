// Visual & surface customizer (client side): turns settings.appearance into live CSS variables / body attributes.
// Divider color + thickness, Solid / Pattern / Custom Image background surface, panel glass transparency + backdrop
// blur + background dimming, per-provider bar colors, font family, density and UI scale.
import { setProviderColors, withToken } from "./api.js";

export const DEFAULT_APPEARANCE = Object.freeze({
  dividerColor: "#262a33", dividerWidth: 1, surface: "solid", pattern: "hex", panelAlpha: 100, panelBlur: 0, bgDim: 0,
  providerColors: Object.freeze({}), font: "system", density: "balanced", scale: 100, season: "off", bgImage: null,
});
export const PATTERN_LABELS = Object.freeze({ none: "None", hex: "Hex Grid", dots: "Dot Matrix", carbon: "Carbon Weave", topo: "Topographic" });
export const FONT_LABELS = Object.freeze({ system: "System UI", inter: "Inter / Segoe UI", mono: "JetBrains Mono / Consolas" });
export const DENSITY_LABELS = Object.freeze({ compact: "Compact", balanced: "Balanced", cozy: "Cozy" });
export const PROVIDER_COLOR_KEYS = Object.freeze(["gclaude", "claude", "fable", "codex", "gemini", "qwen", "local"]);
export const DEFAULT_PROVIDER_COLORS = Object.freeze({ gclaude: "#f5b942", claude: "#2dd4bf", fable: "#ef4444", codex: "#3b82f6", gemini: "#a78bfa", qwen: "#22c55e", local: "#94a3b8" });

export const withDefaults = (a) => ({ ...DEFAULT_APPEARANCE, ...(a || {}), providerColors: { ...((a && a.providerColors) || {}) } });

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
  const bg = doc.getElementById("appBg");
  if (bg) bg.style.backgroundImage = hasImage ? `url("${withToken(`/api/appearance/background?v=${encodeURIComponent(a.bgImage.version)}`)}")` : "";
  setProviderColors(a.providerColors);
  return a;
}
