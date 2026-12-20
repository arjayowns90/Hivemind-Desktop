// Mechanism: Windows & GPU — CSS that would churn compositor layers or stall video (docs/DESIGN_RULES.md GPU-09, GPU-10).
import { fail, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "gpu_css",
  mechanism: "Windows & GPU",
  rules: ["gpu_css:no-hover-layer-churn", "gpu_css:browser-chrome-in-flow"],
};

const RULE_RE = /([^{}]+)\{([^{}]*)\}/g;
const LAYER_PROP_RE = /(?:^|[;{\s])(?:-webkit-)?(?:backdrop-filter|will-change)\s*:/;

/** `selector { body }` pairs whose selector is a :hover and whose body toggles backdrop-filter / will-change. */
export function hoverLayerChurn(css) {
  const clean = String(css).replace(/\/\*[\s\S]*?\*\//g, "");
  const hits = [];
  for (const m of clean.matchAll(RULE_RE)) if (/:hover\b/.test(m[1]) && LAYER_PROP_RE.test(m[2])) hits.push(m[1].replace(/\s+/g, " ").trim().slice(0, 120));
  return hits;
}

export async function run(ctx) {
  const out = [];
  // the scanner must catch the pattern it guards against
  const probe = ".x:hover { color: red; will-change: transform }\n.y { backdrop-filter: blur(4px) }\n@media (min-width: 1px) { .z:hover{backdrop-filter:blur(2px)} }";
  const css = ctx.list({ under: "web", ext: ".css" });
  if (hoverLayerChurn(probe).length !== 2) out.push(fail("gpu_css:no-hover-layer-churn", "scanner self-test failed: both :hover probe rules must be flagged, the plain one not"));
  else if (!css.some((f) => f.rel === "web/styles.css")) out.push(fail("gpu_css:no-hover-layer-churn", "web/styles.css not scanned"));
  else {
    const bad = [];
    for (const f of css) for (const sel of hoverLayerChurn(f.text)) bad.push(`${f.rel}: ${sel}`);
    out.push(verdict("gpu_css:no-hover-layer-churn", bad, `${css.length} CSS files clean`));
  }

  const styles = ctx.text("web/styles.css") || "";
  const inflow = [];
  if (!/body\[data-tab="browser"\][^{}]*\.ah-panel\s*\{[^}]*transition:\s*none/.test(styles)) inflow.push("web/styles.css: auto-hide panels must use `transition: none` while the Browser tab is visible (body[data-tab=\"browser\"] … .ah-panel)");
  out.push(verdict("gpu_css:browser-chrome-in-flow", inflow));
  return out;
}
