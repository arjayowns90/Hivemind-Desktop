// Proves the permanent guard suite (tests/guards/, scripts/run_guards.mjs) is not vacuous: the real repo passes, and
// injecting each banned pattern into an in-memory copy of the repo index makes exactly the matching check fail.
import { describe, test, before } from "node:test";
import assert from "node:assert/strict";
import { runAllGuards } from "../scripts/run_guards.mjs";
import { indexRepo, REPO_ROOT } from "./guards/_scan.mjs";

let base;
before(() => { base = indexRepo(REPO_ROOT); });

/** Run the suite on a mutated copy of the index; returns the failing rule ids. */
async function failingAfter(mutate) {
  const files = new Map(base);
  mutate(files);
  const rep = await runAllGuards({ files });
  return rep.failures.map((f) => f.rule).sort();
}
const append = (files, rel, text) => files.set(rel, `${files.get(rel) ?? ""}\n${text}\n`);
const edit = (files, rel, from, to) => {
  const s = files.get(rel);
  assert.ok(s && s.includes(from), `${rel} must contain ${from}`);
  files.set(rel, s.replace(from, to));
};

describe("permanent guard suite", () => {
  test("the real repo passes every guard check in under 2 s", async () => {
    const rep = await runAllGuards();
    assert.deepEqual(rep.failures.map((f) => `${f.rule}: ${f.detail}`), []);
    assert.ok(rep.results.length >= 38, `expected >= 38 checks, got ${rep.results.length}`);
    assert.ok(rep.ms < 2000, `suite took ${Math.round(rep.ms)} ms`);
  });

  const cases = [
    ["gpu_surface:no-popup-hwnd", (f) => append(f, "src-tauri/src/lib.rs", "const BAD: u32 = WS_POPUP.0;")],
    ["gpu_surface:no-popup-hwnd", (f) => f.set("src-tauri/src/popup_menu.rs", "// native popup\n")],
    ["gpu_surface:no-window-region", (f) => append(f, "src-tauri/src/native_browser.rs", "fn r() { unsafe { SetWindowRgn(h, None, true) }; }")],
    ["gpu_surface:no-nc-override", (f) => append(f, "src-tauri/src/lib.rs", "fn p(m: u32) -> bool { m == WM_NCPAINT }")],
    ["gpu_surface:opaque-permanent-windows", (f) => edit(f, "src-tauri/tauri.conf.json", "\"label\": \"main\",", "\"label\": \"main\", \"transparent\": true,")],
    ["gpu_surface:opaque-permanent-windows", (f) => append(f, "src-tauri/src/lib.rs", "fn pop(app: &AppHandle) { let _ = WebviewWindowBuilder::new(app, \"popout-x\", url).additional_browser_args(webview_args()).transparent(true).build(); }")],
    ["gpu_surface:clip-styles-enforced", (f) => edit(f, "src-tauri/src/native_browser.rs", "WS_CLIPSIBLINGS.0 | WS_CLIPCHILDREN.0", "WS_CLIPCHILDREN.0")],
    ["gpu_surface:no-global-resource-filter", (f) => append(f, "src-tauri/src/native_browser.rs", "fn f() { let s = HSTRING::from(\"*\"); }")],
    ["gpu_surface:no-synthetic-pinch", (f) => append(f, "web/lens_zoom.js", "send(\"Input.synthesizePinchGesture\", {});")],
    ["gpu_args:identical-browser-args", (f) => append(f, "src-tauri/src/lib.rs", "fn w(app: &AppHandle) { let _ = WebviewWindowBuilder::new(app, \"x\", url).title(\"x\").build(); }")],
    ["gpu_css:no-hover-layer-churn", (f) => append(f, "web/styles.css", ".top-icon:hover { will-change: transform; }")],
    ["gpu_css:browser-chrome-in-flow", (f) => edit(f, "web/styles.css", "body[data-tab=\"browser\"] .ql-host.ah-cell > .ah-panel { transition: none !important; }", "")],
    ["gpu_docs:bans-documented", (f) => edit(f, "AGENTS.md", "SetWindowRgn", "SetWindowRegion")],
    ["menus_overlays:no-native-popup-menu", (f) => append(f, "src-tauri/src/lib.rs", "fn m() { unsafe { TrackPopupMenu(menu, 0, 0, 0, 0, hwnd, None) }; }")],
    ["menus_overlays:airspace-covers-overlays", (f) => edit(f, "web/airspace.js", ".composer-menu, ", "")],
    ["menus_overlays:toast-over-page-compact", (f) => edit(f, "web/api.js", "el.style.bottom = \"\"", "el.style.bottom = \"8px\"")],
    ["menus_overlays:solo-stage-no-header", (f) => edit(f, "web/styles.css", ".dock-pane[data-stage=\"solo\"] > .dock-head { display: none; }", "")],
    ["background_commands:node-spawn-hidden", (f) => f.set("server/zz_probe.mjs", "import { spawn } from \"node:child_process\";\nexport const go = () => spawn(\"git\", [\"status\"], { stdio: \"ignore\" });\n")],
    ["background_commands:powershell-hidden-args", (f) => f.set("server/zz_probe.mjs", "import { execHidden } from \"./subprocess.mjs\";\nexport const go = () => execHidden(\"powershell.exe\", [\"-Command\", \"Get-Date\"], {}, () => {});\n")],
    ["background_commands:rust-no-console", (f) => append(f, "src-tauri/src/lib.rs", "fn k() { let _ = std::process::Command::new(\"taskkill\").args([\"/F\"]).spawn(); }")],
    ["audio:event-driven-no-poll", (f) => edit(f, "src-tauri/src/audio_branding.rs", "fn OnSessionCreated(", "fn OnSessionCreated(/* poll */ ) { std::thread::sleep(d) }\n fn OnSessionCreatedOld(")],
    ["startup_updates:installer-no-recursive-delete", (f) => append(f, "src-tauri/nsis/hooks.nsh", "  RMDir /r \"$INSTDIR\"")],
    ["startup_updates:server-spawn-hidden", (f) => edit(f, "src-tauri/src/lib.rs", "const CREATE_NO_WINDOW: u32 = 0x0800_0000;", "const CREATE_NO_WINDOW: u32 = 0;")],
    ["startup_updates:reveal-gate-bounded", (f) => edit(f, "web/reveal_gate.js", "Promise.allSettled(", "Promise.all(")],
    ["settings:hw-accel-default-on", (f) => edit(f, "server/state_store.mjs", "hardwareAcceleration: true", "hardwareAcceleration: false")],
    ["settings:gpu-off-only-by-setting", (f) => append(f, "src-tauri/src/lib.rs", "const FORCE: &str = \"--disable-gpu-compositing\";")],
    ["workers:design-rules-injected", (f) => edit(f, "server/orchestrator.mjs", "import { resolveDesignRulesForTask, checkFixGuardGate } from \"./design_rules.mjs\";", "import { checkFixGuardGate } from \"./design_rules.mjs\";")],
    ["doc_sync:rules-have-guards", (f) => append(f, "docs/DESIGN_RULES.md", "### GPU-99: Probe\n- Applies-To: src-tauri/**\n- Guard: gpu_surface:not-registered\n- Rule: probe")],
    ["doc_sync:checks-documented", (f) => edit(f, "docs/DESIGN_RULES.md", "- Guard: gpu_surface:no-synthetic-pinch", "- Guard: MANUAL")],
    ["doc_sync:manual-cap", (f) => append(f, "docs/DESIGN_RULES.md", [1, 2, 3].map((n) => `### WRK-9${n}: Probe ${n}\n- Applies-To: web/**\n- Guard: MANUAL\n- Rule: probe`).join("\n"))],
    ["doc_sync:contract-format", (f) => append(f, "docs/DESIGN_RULES.md", "### WRK-90: No rule line\n- Applies-To: web/**\n- Guard: MANUAL")],
  ];
  for (const [rule, mutate] of cases) {
    test(`catches a ${rule} violation`, async () => {
      const failing = await failingAfter(mutate);
      assert.ok(failing.includes(rule), `${rule} must fail; failing: ${failing.join(", ") || "none"}`);
    });
  }
});
