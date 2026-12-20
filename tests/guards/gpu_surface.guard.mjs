// Mechanism: Windows & GPU — no competing OS surfaces over a live GPU WebView2 (docs/DESIGN_RULES.md GPU-01..GPU-03,
// GPU-05..GPU-08). Migrated from tests/v131_gpu_design_rules.test.mjs and widened to every Rust file in src-tauri/.
import { verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "gpu_surface",
  mechanism: "Windows & GPU",
  rules: [
    "gpu_surface:no-popup-hwnd",
    "gpu_surface:no-window-region",
    "gpu_surface:no-nc-override",
    "gpu_surface:opaque-permanent-windows",
    "gpu_surface:clip-styles-enforced",
    "gpu_surface:no-global-resource-filter",
    "gpu_surface:no-synthetic-pinch",
  ],
};

/** Short-lived transition windows that may be transparent; every other WebView2 window stays opaque. */
export const TRANSPARENT_OK = Object.freeze(["splash", "reveal"]);

const scanBans = (files, bans) => {
  const bad = [];
  for (const { rel, text } of files) for (const b of bans) if (b.re.test(text)) bad.push(`${rel}: ${b.name}`);
  return bad;
};

export async function run(ctx) {
  const rust = ctx.list({ under: "src-tauri/src", ext: ".rs" });
  const out = [];

  const popup = scanBans(rust, [
    { name: "WS_POPUP overlay window", re: /\bWS_POPUP\b/ },
    { name: "CS_DROPSHADOW shadowed window class", re: /\bCS_DROPSHADOW\b/ },
  ]);
  if (ctx.has("src-tauri/src/popup_menu.rs")) popup.push("src-tauri/src/popup_menu.rs: native popup menu module must not exist");
  out.push(verdict("gpu_surface:no-popup-hwnd", popup, `${rust.length} Rust files clean`));

  out.push(verdict("gpu_surface:no-window-region", scanBans(rust, [{ name: "SetWindowRgn on a GPU webview", re: /\bSetWindowRgn\b/ }])));
  out.push(verdict("gpu_surface:no-nc-override", scanBans(rust, [
    { name: "WM_NCACTIVATE override", re: /\bWM_NCACTIVATE\b/ },
    { name: "WM_NCPAINT override", re: /\bWM_NCPAINT\b/ },
  ])));

  // GPU-05: tauri.conf.json windows + every Rust `.transparent(true)` builder
  const opaque = [];
  const conf = ctx.json("src-tauri/tauri.conf.json");
  if (!conf) opaque.push("src-tauri/tauri.conf.json: missing or not JSON");
  for (const w of conf?.app?.windows || []) {
    if (w.transparent === true && !TRANSPARENT_OK.includes(w.label)) opaque.push(`src-tauri/tauri.conf.json: window '${w.label}' is transparent (only ${TRANSPARENT_OK.join(" / ")} may be)`);
  }
  for (const { rel } of rust) {
    const code = ctx.rust(rel);
    for (const m of code.matchAll(/\.transparent\(\s*true\s*\)/g)) {
      const before = code.slice(0, m.index);
      const start = Math.max(before.lastIndexOf("WebviewWindowBuilder::new("), before.lastIndexOf("WebviewBuilder::new("));
      const chain = start < 0 ? "" : code.slice(start, m.index);
      const label = /Builder::new\(\s*[^,]+,\s*"([^"]+)"/.exec(chain)?.[1] || null;
      if (!label || !TRANSPARENT_OK.includes(label) || /;/.test(chain.replace(/"[^"]*"/g, ""))) opaque.push(`${rel}: .transparent(true) on window '${label || "unknown"}' (only ${TRANSPARENT_OK.join(" / ")} may be transparent)`);
    }
  }
  out.push(verdict("gpu_surface:opaque-permanent-windows", opaque));

  const clip = [];
  for (const rel of ["src-tauri/src/lib.rs", "src-tauri/src/native_browser.rs"]) {
    const code = ctx.rust(rel);
    if (code == null) clip.push(`${rel}: missing`);
    else if (!/WS_CLIPSIBLINGS\.0\s*\|\s*WS_CLIPCHILDREN\.0/.test(code)) clip.push(`${rel}: WRY_WEBVIEW must get WS_CLIPSIBLINGS | WS_CLIPCHILDREN`);
  }
  out.push(verdict("gpu_surface:clip-styles-enforced", clip));

  out.push(verdict("gpu_surface:no-global-resource-filter", scanBans(rust, [
    { name: "global '*' WebResourceRequested filter", re: /AddWebResourceRequestedFilter\s*\(\s*w!\(\s*"\*"\s*\)/ },
    { name: "global '*' WebResourceRequested filter (HSTRING)", re: /AddWebResourceRequestedFilter\s*\(\s*(?:&\s*)?(?:PCWSTR\s*\(\s*)?(?:&\s*)?HSTRING::from\(\s*"\*"\s*\)/ },
    { name: "HSTRING::from(\"*\") wildcard (global resource filter)", re: /HSTRING::from\(\s*"\*"\s*\)/ },
  ])));

  const code = [
    ...rust,
    ...ctx.list({ under: "src-tauri/src", ext: ".js" }),
    ...ctx.list({ under: "web", ext: [".js", ".mjs", ".html"] }),
    ...ctx.list({ under: "server", ext: [".mjs", ".js", ".cjs"] }),
  ];
  out.push(verdict("gpu_surface:no-synthetic-pinch", scanBans(code, [{ name: "Input.synthesizePinchGesture", re: /Input\.synthesizePinchGesture/ }]), `${code.length} files clean`));
  return out;
}
