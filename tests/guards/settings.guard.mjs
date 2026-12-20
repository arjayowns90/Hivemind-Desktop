// Mechanism: Settings — safe defaults, GPU-off only by the user's choice, per-aspect layouts follow the user
// (docs/DESIGN_RULES.md SET-01..SET-03).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "settings",
  mechanism: "Settings",
  rules: ["settings:hw-accel-default-on", "settings:gpu-off-only-by-setting", "settings:aspect-layout-forks-on-edit"],
};

export async function run(ctx) {
  const out = [];
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";

  const hw = [];
  if (!/hardwareAcceleration:\s*true/.test(ctx.text("server/state_store.mjs") || "")) hw.push("server/state_store.mjs: settings.hardwareAcceleration must default to true");
  if (!/"hardwareAcceleration"\)\?\.as_bool\(\)\)\s*\.unwrap_or\(true\)/.test(lib)) hw.push("src-tauri/src/lib.rs: initial_hardware_acceleration() must fall back to true (unwrap_or(true))");
  out.push(verdict("settings:hw-accel-default-on", hw));

  const gpu = [];
  const FLAG = "--disable-gpu-compositing";
  for (const { rel } of ctx.list({ under: "src-tauri/src", ext: ".rs" })) {
    const code = ctx.rust(rel);
    for (const m of code.matchAll(/--disable-gpu-compositing/g)) {
      const stmt = code.slice(Math.max(0, code.lastIndexOf(";", m.index) + 1), m.index);
      if (!/const WEBVIEW_ARGS_NO_GPU\s*:/.test(stmt)) gpu.push(`${rel}:${code.slice(0, m.index).split("\n").length}: ${FLAG} outside the WEBVIEW_ARGS_NO_GPU constant`);
    }
  }
  if (!/const WEBVIEW_ARGS_NO_GPU:[^;]*--disable-gpu-compositing/.test(lib)) gpu.push(`src-tauri/src/lib.rs: WEBVIEW_ARGS_NO_GPU must hold ${FLAG}`);
  if (!/if initial_hardware_acceleration\(\) \{ WEBVIEW_ARGS \} else \{ WEBVIEW_ARGS_NO_GPU \}/.test(lib)) gpu.push("src-tauri/src/lib.rs: webview_args() must pick WEBVIEW_ARGS_NO_GPU only when the setting is off");
  for (const { rel, text } of [...ctx.list({ under: "src-tauri", ext: ".json" }).filter((f) => !f.rel.startsWith("src-tauri/gen/")), ...ctx.list({ under: "web", ext: [".js", ".html"] }), ...ctx.list({ under: "server", ext: ".mjs" })]) {
    if (text.includes(FLAG)) gpu.push(`${rel}: ${FLAG} hardcoded (only the user's Hardware Acceleration setting may turn GPU compositing off)`);
  }
  out.push(verdict("settings:gpu-off-only-by-setting", gpu));

  const asp = [];
  if (!/forkAspectProfileOnEdit\(layoutNow\(\)/.test(ctx.text("web/app.js") || "")) asp.push("web/app.js: layout commits must go through forkAspectProfileOnEdit()");
  try {
    const F = await import(pathToFileURL(path.join(ctx.root, "web", "flex_tree.js")).href);
    const L = F.defaultLayout();
    const base = F.profileForBucket(L, "standard_16_9");
    const presets = F.ASPECT_BUCKETS.filter((b) => F.profileForBucket(L, b) !== base);
    if (presets.length) asp.push(`web/flex_tree.js: default layout hardcodes other presets for ${presets.join(", ")} (must start identical to 16:9)`);
    const prev = { ...L, profiles: { ...L.profiles, [base]: L.profiles?.[base] || F.builtinTree(base) } };
    const edited = { ...prev, profiles: { ...prev.profiles, [base]: F.builtinTree("Command Center Gen 2") } };
    const forked = F.forkAspectProfileOnEdit(prev, edited, "superwide_32_9");
    if (forked.aspectProfiles?.standard_16_9 !== base) asp.push("web/flex_tree.js: an edit in 32:9 moved the 16:9 profile");
    if (JSON.stringify(forked.profiles?.[base]) !== JSON.stringify(prev.profiles[base])) asp.push("web/flex_tree.js: an edit in 32:9 changed the 16:9 layout");
    if (!forked.aspectProfiles?.superwide_32_9 || forked.aspectProfiles.superwide_32_9 === base) asp.push("web/flex_tree.js: the first edit in 32:9 must fork its own profile");
  } catch (e) { asp.push(`web/flex_tree.js: aspect fork self-test failed: ${e?.message || e}`); }
  out.push(verdict("settings:aspect-layout-forks-on-edit", asp));
  return out;
}
