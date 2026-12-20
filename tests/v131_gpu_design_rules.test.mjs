// Hivemind Desktop — Automated GPU Safety & Design Rules Guard (docs/DESIGN_RULES.md)
// Fails immediately if any banned Win32 / DWM / WebView2 / layout anti-pattern is ever re-introduced.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), "utf8");
const rustFiles = () => fs.readdirSync(path.join(ROOT, "src-tauri", "src"))
  .filter((f) => f.endsWith(".rs"))
  .map((f) => ({ name: f, src: read("src-tauri", "src", f) }));

describe("GPU Safety & Design Rules Bible Guard (docs/DESIGN_RULES.md)", () => {
  test("Design Rules Bible and root AGENTS.md exist and document the GPU bans", () => {
    const bible = read("docs", "DESIGN_RULES.md");
    const agents = read("AGENTS.md");
    for (const key of ["CS_DROPSHADOW", "WS_POPUP", "SetWindowRgn", "WM_NCACTIVATE", "WM_NCPAINT", "Input.synthesizePinchGesture", "webview_args()"]) {
      assert.ok(bible.includes(key), `docs/DESIGN_RULES.md must document ${key}`);
      assert.ok(agents.includes(key), `AGENTS.md must reference ${key}`);
    }
  });

  test("ZERO banned Win32 / DWM / WebView2 glitch patterns exist in src-tauri/src/*.rs", () => {
    const banned = [
      { name: "CS_DROPSHADOW", re: /\bCS_DROPSHADOW\b/ },
      { name: "WS_POPUP overlay window", re: /\bWS_POPUP\b/ },
      { name: "SetWindowRgn on GPU webview", re: /\bSetWindowRgn\b/ },
      { name: "WM_NCACTIVATE override", re: /\bWM_NCACTIVATE\b/ },
      { name: "WM_NCPAINT override", re: /\bWM_NCPAINT\b/ },
      { name: "Input.synthesizePinchGesture", re: /Input\.synthesizePinchGesture/ },
      { name: "Global '*' WebResourceRequested filter", re: /AddWebResourceRequestedFilter\s*\(\s*w!\(\s*"\*"\s*\)/ },
      // v1.3.35: the same global filter spelled through an HSTRING (inline or via a variable) is banned too
      { name: "Global '*' WebResourceRequested filter (HSTRING)", re: /AddWebResourceRequestedFilter\s*\(\s*(?:&\s*)?(?:PCWSTR\s*\(\s*)?(?:&\s*)?HSTRING::from\(\s*"\*"\s*\)/ },
      { name: "HSTRING::from(\"*\") wildcard (global resource filter)", re: /HSTRING::from\(\s*"\*"\s*\)/ },
    ];
    for (const file of rustFiles()) {
      for (const rule of banned) {
        assert.doesNotMatch(file.src, rule.re, `BANNED GPU/DWM pattern (${rule.name}) found in src-tauri/src/${file.name}`);
      }
    }
    assert.ok(!fs.existsSync(path.join(ROOT, "src-tauri", "src", "popup_menu.rs")), "popup_menu.rs must not exist");
  });

  test("tauri.conf.json keeps permanent windows opaque and shares identical additionalBrowserArgs", () => {
    const conf = JSON.parse(read("src-tauri", "tauri.conf.json"));
    const wins = conf.app?.windows || [];
    assert.ok(wins.length >= 2);
    const firstArgs = String(wins[0].additionalBrowserArgs || "");
    assert.ok(firstArgs.length > 0, "windows must define shared additionalBrowserArgs");
    for (const w of wins) {
      assert.equal(
        String(w.additionalBrowserArgs || ""),
        firstArgs,
        `window '${w.label}' must share identical additionalBrowserArgs across all WebView2 surfaces`,
      );
      if (w.label === "main") {
        assert.notEqual(w.transparent, true, "main window must stay opaque (never transparent: true)");
      }
    }
  });

  test("v1.3.35: no :hover rule in web/*.css toggles backdrop-filter or will-change (GPU layer churn)", () => {
    const cssFiles = fs.readdirSync(path.join(ROOT, "web")).filter((f) => f.endsWith(".css"));
    assert.ok(cssFiles.includes("styles.css"), "web/styles.css is scanned");
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    const bad = [];
    for (const f of cssFiles) {
      const css = read("web", f).replace(/\/\*[\s\S]*?\*\//g, "");
      for (const m of css.matchAll(ruleRe)) {
        const selector = m[1].trim();
        if (!/:hover\b/.test(selector)) continue;
        if (/(?:^|[;{\s])(?:-webkit-)?(?:backdrop-filter|will-change)\s*:/.test(m[2])) bad.push(`web/${f}: ${selector.replace(/\s+/g, " ").slice(0, 120)}`);
      }
    }
    assert.deepEqual(bad, [], `BANNED hover layer churn (backdrop-filter / will-change on :hover):\n${bad.join("\n")}`);
    // the scanner itself catches the pattern it guards against
    const probe = ".x:hover { color: red; will-change: transform }\n.y { backdrop-filter: blur(4px) }\n@media (min-width: 1px) { .z:hover{backdrop-filter:blur(2px)} }";
    const hits = [...probe.matchAll(ruleRe)].filter((m) => /:hover\b/.test(m[1]) && /(?:^|[;{\s])(?:-webkit-)?(?:backdrop-filter|will-change)\s*:/.test(m[2])).length;
    assert.equal(hits, 2, "probe: both :hover rules flagged, the plain .y rule is not");
  });

  test("hardwareAcceleration defaults to true (never forced off)", () => {
    const store = read("server", "state_store.mjs");
    assert.match(store, /hardwareAcceleration:\s*true/, "hardwareAcceleration must default to true");
  });

  test("over-page toast clears inline bottom so it can never stretch vertically", () => {
    const css = read("web", "styles.css");
    const api = read("web", "api.js");
    assert.match(css, /\.toast\.over-page\s*\{[^}]*bottom:\s*auto\s*!important/, ".toast.over-page must force bottom: auto !important");
    assert.match(api, /el\.style\.bottom\s*=\s*""/, "toast() must clear inline bottom when over-page");
  });

  test("v2.1.7: the unified guard suite (scripts/run_guards.mjs) passes every Windows & GPU check plus doc sync", async () => {
    const { runAllGuards } = await import("../scripts/run_guards.mjs");
    const rep = await runAllGuards({ only: ["gpu_"] });
    const ran = new Set(rep.results.map((r) => r.guard));
    for (const g of ["gpu_surface", "gpu_args", "gpu_css", "gpu_docs", "doc_sync"]) assert.ok(ran.has(g), `${g} guard ran`);
    assert.deepEqual(rep.failures.map((f) => `${f.rule}: ${f.detail}`), []);
  });
});
