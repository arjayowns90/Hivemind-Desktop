// Mechanism: Settings — safe defaults, GPU-off only by the user's choice, per-aspect layouts follow the user, the close
// button hides to the system tray by default, and provider labels / colors have one source (docs/DESIGN_RULES.md SET-01..SET-05).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verdict, stripJsComments } from "./_scan.mjs";

export const guardMeta = {
  id: "settings",
  mechanism: "Settings",
  rules: ["settings:hw-accel-default-on", "settings:gpu-off-only-by-setting", "settings:aspect-layout-forks-on-edit", "settings:close-to-tray-default-on", "settings:provider-table-single-source"],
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

  // SET-04: closeToTray defaults ON (× hides to the tray) in all four layers; nothing forces existing installs off
  const ctt = [];
  const store = ctx.text("server/state_store.mjs") || "";
  if (!/DEFAULT_WINDOW_SETTINGS = Object\.freeze\(\{[^}]*\bcloseToTray:\s*true\b/.test(store)) ctt.push("server/state_store.mjs: DEFAULT_WINDOW_SETTINGS.closeToTray must default to true");
  if (/closeToTrayDefault\w*Migrated|settings\.closeToTray\s*=\s*false\b/.test(stripJsComments(store))) ctt.push("server/state_store.mjs: must not migrate or force closeToTray off (only the user's toggle may turn it off)");
  if (!/"closeToTray"\)\?\.as_bool\(\)\)\s*\.unwrap_or\(true\)/.test(lib)) ctt.push("src-tauri/src/lib.rs: initial_close_to_tray() must fall back to true (unwrap_or(true))");
  for (const rel of ["web/app.js", "web/settings_modal.js"]) {
    const t = ctx.text(rel) || "";
    if (!/closeToTray !== false/.test(t)) ctt.push(`${rel}: read closeToTray as default-on (!== false)`);
  }
  for (const { rel, text } of ctx.list({ under: "web", ext: [".js", ".html"] })) if (/closeToTray\s*===\s*true/.test(text)) ctt.push(`${rel}: closeToTray === true treats a missing value as OFF`);
  out.push(verdict("settings:close-to-tray-default-on", ctt));

  // SET-05: provider display labels and colors live only in server/providers_meta.mjs
  const one = [];
  const META_REL = "server/providers_meta.mjs";
  let meta = null;
  try { meta = (await import(pathToFileURL(path.join(ctx.root, "server", "providers_meta.mjs")).href)).PROVIDER_META; } catch (e) { one.push(`${META_REL}: cannot load PROVIDER_META (${e?.message || e})`); }
  if (meta) {
    const colors = new Set(Object.values(meta).map((m) => String(m.color || "").toLowerCase()).filter(Boolean));
    const labels = new Set(Object.values(meta).flatMap((m) => [m.short, m.name]).filter(Boolean));
    for (const rel of ["web/api.js", "web/customizer.js", "server/appearance.mjs", "server/discovery.mjs"]) {
      const code = stripJsComments(ctx.text(rel) || "");
      for (const m of code.matchAll(/\b([a-z][a-z0-9]*)\s*:\s*"(#[0-9a-fA-F]{6})"/g)) {
        if (meta[m[1]] && colors.has(m[2].toLowerCase())) one.push(`${rel}: hardcoded provider color ${m[1]}: "${m[2]}" (read it from ${META_REL})`);
      }
      for (const m of code.matchAll(/\b([a-z][a-z0-9]*)\s*:\s*"([^"\n]{1,40})"/g)) {
        if ((meta[m[1]] || m[1] === "short") && labels.has(m[2])) one.push(`${rel}: hardcoded provider label ${m[1]}: "${m[2]}" (read it from ${META_REL})`);
      }
    }
  }
  const imp = (rel) => /from "\.\/providers_meta\.mjs"/.test(ctx.text(rel) || "");
  for (const rel of ["server/appearance.mjs", "server/discovery.mjs", "server/index.mjs"]) if (!imp(rel)) one.push(`${rel}: must import the provider table from ./providers_meta.mjs`);
  if (!/providerMeta:\s*providerMetaPayload\(\)/.test(ctx.text("server/index.mjs") || "")) one.push("server/index.mjs: GET /api/state must include providerMeta: providerMetaPayload()");
  if (!/export function setProviderMeta\(/.test(ctx.text("web/api.js") || "")) one.push("web/api.js: must export setProviderMeta() to load the server table");
  if (!/setProviderMeta\(st\.providerMeta\)/.test(ctx.text("web/app.js") || "")) one.push("web/app.js: refreshState() must call setProviderMeta(st.providerMeta)");
  if (!/export \{[^}]*DEFAULT_PROVIDER_COLORS[^}]*\} from "\.\/api\.js"/.test(ctx.text("web/customizer.js") || "")) one.push("web/customizer.js: must re-export DEFAULT_PROVIDER_COLORS from ./api.js");
  out.push(verdict("settings:provider-table-single-source", one));
  return out;
}
