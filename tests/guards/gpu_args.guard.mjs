// Mechanism: Windows & GPU — one identical WebView2 argument set everywhere (docs/DESIGN_RULES.md GPU-04).
import { verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "gpu_args",
  mechanism: "Windows & GPU",
  rules: ["gpu_args:identical-browser-args"],
};

const BUILDER_RE = /\bWebview(?:Window)?Builder::(?:new|from_config)\(/g;
const SHARED_ARGS_RE = /\.additional_browser_args\(\s*(?:crate::)?webview_args\(\)\s*\)/;

export async function run(ctx) {
  const bad = [];
  const conf = ctx.json("src-tauri/tauri.conf.json");
  const wins = conf?.app?.windows || [];
  if (!wins.length) bad.push("src-tauri/tauri.conf.json: no app.windows found");
  const first = String(wins[0]?.additionalBrowserArgs || "");
  if (wins.length && !first) bad.push("src-tauri/tauri.conf.json: windows must define shared additionalBrowserArgs");
  for (const w of wins) {
    if (String(w.additionalBrowserArgs || "") !== first) bad.push(`src-tauri/tauri.conf.json: window '${w.label}' additionalBrowserArgs differ from '${wins[0].label}'`);
  }
  let builders = 0;
  for (const { rel } of ctx.list({ under: "src-tauri/src", ext: ".rs" })) {
    const code = ctx.rust(rel);
    const hits = [...code.matchAll(BUILDER_RE)];
    hits.forEach((m, i) => {
      builders++;
      const end = Math.min(i + 1 < hits.length ? hits[i + 1].index : code.length, m.index + 2500);
      const seg = code.slice(m.index, end);
      if (!SHARED_ARGS_RE.test(seg)) bad.push(`${rel}:${code.slice(0, m.index).split("\n").length}: WebView2 builder without .additional_browser_args(webview_args())`);
    });
    for (const m of code.matchAll(/\.additional_browser_args\(([^)]*\)?)\s*\)/g)) {
      if (!/^\s*(?:crate::)?webview_args\(\)\s*$/.test(m[1])) bad.push(`${rel}: additional_browser_args(${m[1].trim()}) - must be webview_args()`);
    }
  }
  if (!builders) bad.push("src-tauri/src: no WebView2 builders found (scanner broken?)");
  return [verdict("gpu_args:identical-browser-args", bad, `${wins.length} config windows + ${builders} Rust builders share webview_args()`)];
}
