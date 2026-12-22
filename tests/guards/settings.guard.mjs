// Mechanism: Settings — safe defaults, GPU-off only by the user's choice, per-aspect layouts follow the user, the close
// button hides to the system tray by default, provider labels / colors have one source, and the machine-local voice
// models folder is validated, busy-locked and migrated safely (docs/DESIGN_RULES.md SET-01..SET-06).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verdict, stripJsComments, blockAfter } from "./_scan.mjs";

export const guardMeta = {
  id: "settings",
  mechanism: "Settings",
  rules: ["settings:hw-accel-default-on", "settings:gpu-off-only-by-setting", "settings:aspect-layout-forks-on-edit", "settings:close-to-tray-default-on", "settings:provider-table-single-source", "settings:voice-models-dir-safe"],
};

export async function run(ctx) {
  const out = [];
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";

  const hw = [];
  if (!/hardwareAcceleration:\s*true/.test(ctx.text("server/state_store.mjs") || "")) hw.push("server/state_store.mjs: settings.hardwareAcceleration must default to true");
  if (!/"hardwareAcceleration"\)\?\.as_bool\(\)\)\s*\.unwrap_or\(true\)/.test(lib)) hw.push("src-tauri/src/lib.rs: initial_hardware_acceleration() must fall back to true (unwrap_or(true))");
  if (!/shell-settings\.json/.test(lib) || !/v2_migrated\.marker/.test(lib)) hw.push("src-tauri/src/lib.rs: startup shell switches must read shell-settings.json first and check v2_migrated.marker before falling back to legacy state.json");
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

  // SET-06: machine-local models folder, strict path validation, 409 busy lock, verified migration, no silent C: fallback
  const md = [];
  const vm = ctx.text("server/voice_models.mjs") || "";
  const idx = ctx.text("server/index.mjs") || "";
  const vc = ctx.text("server/voice.mjs") || "";
  const bs = ctx.text("server/backup_sync.mjs") || "";
  const bodyOf = (text, sig) => { const i = text.indexOf(sig); if (i < 0) return ""; const b = text.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(text, b + 2); };
  if (!/export const MACHINE_LOCAL_FILE = "machine_local\.json";/.test(vm) || !/BACKUP_MACHINE_LOCAL = Object\.freeze\(\[[^\]]*MACHINE_LOCAL_FILE\]/.test(bs)) md.push("server/voice_models.mjs + backup_sync.mjs: modelsDir lives in machine_local.json, which is never exported or restored");
  const val = bodyOf(vm, "export function validateModelsDirPath(");
  for (const [re, why] of [[/if \(isUncLike\(s\)\) throw/, "UNC paths"], [/path\.parse\(abs\)\.root/, "drive roots"], [/winDir && sameOrInside\(abs, winDir\)/, "%WINDIR%"], [/installDir && sameOrInside\(abs, installDir\)/, "the install folder"], [/dataDir && sameOrInside\(abs, dataDir\)/, "folders inside <dataDir>"], [/seg === "\.\."/, "'..' traversal"], [/if \(lst\.isSymbolicLink\(\)\) throw/, "junction / symlink escapes"]]) {
    if (!re.test(val)) md.push(`server/voice_models.mjs: validateModelsDirPath() must reject ${why}`);
  }
  const mm = bodyOf(vm, "export function createModelManager(");
  const dl = bodyOf(vm, "  function download(");
  if (!/const root = \(\) => \(typeof modelsDir === "function" \? modelsDir\(\) : modelsDir\);/.test(mm) || !/assertUsable\(\);[^\n]*\n\s*if \(m\.kind !== "runtime" && !installed\("runtime"\)\) enqueue\("runtime"\);/.test(dl) || !/assertUsable\(\); \/\/ a folder that vanished/.test(vm) || !/ds\?\.state === "missing" \|\| ds\?\.state === "unwritable"\) throw httpError\(409, MODELS_DIR_UNAVAILABLE_ERROR/.test(mm) || !/MODELS_DIR_UNAVAILABLE_ERROR = "Models folder unavailable — reconnect drive or reset to default"/.test(vm)) md.push("server/voice_models.mjs: one dynamic modelsDir getter; a missing / unwritable folder must BLOCK downloads (never a silent C: fallback)");
  if (!/modelsDir: \(\) => resolveModelsDir\(\), dirStatus: modelsFolderStatus/.test(idx) || !/runtimeDir: \(\) => path\.join\(resolveModelsDir\(\), "runtime"\)/.test(idx)) md.push("server/index.mjs: the model manager and the Sherpa runtime thunk must share ONE resolveModelsDir() resolver");
  const sw = bodyOf(idx, "async function setModelsDir(");
  if (!/if \(modelsDirSwitching\) throw/.test(sw) || !/if \(voiceModels\.busy\(\) \|\| voice\.sherpaBusy\(\)\) throw mdErr\([^\n]*\n\s*modelsDirSwitching = true;/.test(sw) || !/const mdErr = \(msg, status = 409\)/.test(idx) || !/await sherpa\.stop\(\);[\s\S]*switchModelsDir\(/.test(sw) || !/validateModelsDirPath\(body\?\.path/.test(sw)) md.push("server/index.mjs: the models-folder switch must be serialized, 409 while a download / Sherpa call runs, validate the path and stop Sherpa first");
  if (!/trackSherpa\(\(\) => sherpa\.tts\(/.test(vc) || !/trackSherpa\(\(\) => sherpa\.streamPush\(/.test(vc) || !/const sherpaBusy = \(\) => activeSherpaCalls > 0;/.test(vc)) md.push("server/voice.mjs: every offline TTS / STT call must be tracked for the 409 busy lock");
  const mig = bodyOf(vm, "export async function switchModelsDir(");
  const commitAt = mig.indexOf("await commit();"); const rmAt = mig.indexOf("fs.rmSync(path.join(fromDir, id)");
  if (commitAt < 0 || rmAt < 0 || commitAt > rmAt || !/if \(!MODEL_SUBFOLDERS\.includes\(id\)\) continue;/.test(mig) || !/const a = treeSizes\(src\); const b = treeSizes\(stage\);/.test(mig) || !/validateInstalledModel\(toDir, id\)\.ok/.test(mig)) md.push("server/voice_models.mjs: switchModelsDir() must verify copies, adopt only validated models, commit machine_local.json BEFORE removing ONLY owned catalog subfolders");
  out.push(verdict("settings:voice-models-dir-safe", md));
  return out;
}
