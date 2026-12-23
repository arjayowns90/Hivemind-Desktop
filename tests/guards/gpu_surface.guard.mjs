// Mechanism: Windows & GPU — no competing OS surfaces over a live GPU WebView2 (docs/DESIGN_RULES.md GPU-01..GPU-03,
// GPU-05..GPU-08, GPU-12). Migrated from tests/v131_gpu_design_rules.test.mjs and widened to every Rust file in src-tauri/.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verdict, blockAfter } from "./_scan.mjs";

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
    "gpu_surface:adblock-filters-scoped",
  ],
};

/** GPU-12: the hard ceiling for scoped ad-block WebView2 filter patterns. */
export const ADBLOCK_PATTERN_CEILING = 250;
const fnBody = (code, name) => { const i = code.search(new RegExp(`\\bfn ${name}\\s*\\(`)); return i < 0 ? null : blockAfter(code, i); };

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

  // GPU-12: ad-block filters stay strictly scoped, capped and non-blocking
  const ab = [];
  const NB = "src-tauri/src/native_browser.rs";
  const nb = ctx.rust(NB) || "";
  const cap = Number(/const ADBLOCK_MAX_SCOPED_PATTERNS:\s*usize\s*=\s*([\d_]+)\s*;/.exec(nb)?.[1]?.replace(/_/g, "") ?? NaN);
  if (!Number.isFinite(cap)) ab.push(`${NB}: const ADBLOCK_MAX_SCOPED_PATTERNS: usize missing`);
  else if (cap > ADBLOCK_PATTERN_CEILING || cap <= 0) ab.push(`${NB}: ADBLOCK_MAX_SCOPED_PATTERNS = ${cap} (must be 1..=${ADBLOCK_PATTERN_CEILING})`);
  const scoped = fnBody(nb, "scoped_adblock_patterns");
  if (!scoped) ab.push(`${NB}: fn scoped_adblock_patterns missing`);
  else {
    const fmts = [...scoped.matchAll(/format!\(\s*"([^"]*)"/g)].map((m) => m[1]).sort();
    if (fmts.join(" | ") !== "https://*.{host}/* | https://{host}/*") ab.push(`${NB}: scoped_adblock_patterns may only emit https://{host}/* and https://*.{host}/* (got ${fmts.join(", ") || "none"})`);
    if (!/ADBLOCK_MAX_SCOPED_PATTERNS/.test(scoped)) ab.push(`${NB}: scoped_adblock_patterns must stop at ADBLOCK_MAX_SCOPED_PATTERNS`);
    if (!/clean_adblock_host/.test(scoped)) ab.push(`${NB}: scoped_adblock_patterns must validate every host (clean_adblock_host, never loopback)`);
  }
  const decision = fnBody(nb, "adblock_decision");
  if (!decision) ab.push(`${NB}: fn adblock_decision missing`);
  else {
    for (const [re, what] of [[/\.lock\(|\.write\(|\.read\(\)/, "a blocking lock"], [/call_cdp|with_core|\.eval\(/, "a CDP / script round-trip"], [/\bemit\(|\.invoke\(|Emitter/, "IPC"], [/reqwest|ureq|TcpStream|std::net::Tcp/, "HTTP"], [/sleep|recv/, "a wait"]]) {
      if (re.test(decision)) ab.push(`${NB}: adblock_decision must stay pure and in-memory (found ${what})`);
    }
    if (!/is_document/.test(decision) || !/is_loopback_host/.test(decision) || !/adblock_site_allowed/.test(decision)) ab.push(`${NB}: adblock_decision must exempt documents, loopback and allowlisted sites`);
  }
  const handlerAt = nb.indexOf("WebResourceRequestedEventHandler::create(");
  const handler = handlerAt < 0 ? "" : nb.slice(handlerAt, nb.indexOf("add_WebResourceRequested(", handlerAt));
  if (!handler) ab.push(`${NB}: WebResourceRequested handler not found`);
  else {
    if (!/\.try_read\(\)/.test(handler) || !/adblock_decision\(/.test(handler)) ab.push(`${NB}: the WebResourceRequested handler must check ad-block rules with a non-blocking try_read() + adblock_decision()`);
    if (/\.lock\(\)|\.rules\s*\.read\(\)|\.write\(\)|call_cdp|\bemit\(/.test(handler)) ab.push(`${NB}: the WebResourceRequested handler must not lock, call CDP or emit IPC per request`);
    if (/\.Source\(|\.Environment\(\)/.test(handler)) ab.push(`${NB}: the WebResourceRequested handler must use the cached page address and environment (no COM round trip per request)`);
    if (!/respond\(ADBLOCK_BLOCKED_STATUS/.test(handler) || !/const ADBLOCK_BLOCKED_STATUS: i32 = 204;/.test(nb) || !/is_blocked_subresource_url\(&raw, port\) \{\s*respond\(403/.test(handler)) ab.push(`${NB}: blocked ads get an empty 204, Hivemind's own server a hard 403`);
    if (!/if block && respond\(ADBLOCK_BLOCKED_STATUS[^{]*\{\s*res_ab\.blocked\.fetch_add\(/.test(handler) || (handler.match(/\.blocked\.fetch_add\(/g) || []).length !== 1 || !/\.is_ok_and\(\|resp\| args\.SetResponse\(&resp\)\.is_ok\(\)\)/.test(handler)) ab.push(`${NB}: the blocked counter may only rise after SetResponse succeeded`);
    // the out-of-handler helpers are COM round trips too: each is used once, and only when the kept value is missing
    const once = (re, gated) => (handler.match(re) || []).length === 1 && gated.test(handler);
    if (!once(/\benv_of\b/g, /if env\.is_none\(\) \{ sender\.as_ref\(\)\.and_then\(env_of\) \}/) || !once(/\bpage_source\b/g, /if source_live \{ None \} else \{ sender\.as_ref\(\)\.map\(page_source\) \}/) || !/let source_live = core\.add_SourceChanged\([^;]*\)\.is_ok\(\);/.test(nb)) ab.push(`${NB}: env_of / page_source may run per request only when the kept environment / SourceChanged is missing`);
  }
  for (const { rel } of rust) {
    const c = ctx.rust(rel) || "";
    for (const m of c.matchAll(/AddWebResourceRequestedFilter\s*\(\s*(?:&\s*)?(?:PCWSTR\s*\(\s*)?(?:&\s*)?(?:HSTRING::from\(\s*|w!\(\s*)?"([^"]*)"/g)) {
      ab.push(`${rel}: literal WebResourceRequested filter "${m[1]}" (only loopback hmd_port patterns + scoped_adblock_patterns() output are allowed)`);
    }
  }
  const adder = fnBody(nb, "add_adblock_filters");
  if (!adder || !/\.take\(ADBLOCK_MAX_SCOPED_PATTERNS\)/.test(adder)) ab.push(`${NB}: add_adblock_filters must register at most ADBLOCK_MAX_SCOPED_PATTERNS patterns`);
  const jsText = ctx.text("server/adblock_rules.mjs");
  const jsCap = Number(/export const ADBLOCK_MAX_SCOPED_PATTERNS\s*=\s*([\d_]+)\s*;/.exec(jsText)?.[1]?.replace(/_/g, "") ?? NaN);
  if (jsCap !== cap) ab.push(`server/adblock_rules.mjs: export const ADBLOCK_MAX_SCOPED_PATTERNS (${jsCap}) must equal the Rust cap (${cap})`);
  try {
    const m = await import(pathToFileURL(path.join(ctx.root, "server", "adblock_rules.mjs")).href);
    if (m.ADBLOCK_MAX_SCOPED_PATTERNS !== cap) ab.push(`server/adblock_rules.mjs: ADBLOCK_MAX_SCOPED_PATTERNS (${m.ADBLOCK_MAX_SCOPED_PATTERNS}) must equal the Rust cap (${cap})`);
    const many = [...Array.from({ length: 400 }, (_, i) => `ads${i}.example.com`), "localhost", "127.0.0.1", "*", "[::1]"];
    const pats = m.toScopedWebView2Patterns(many);
    if (pats.length > ADBLOCK_PATTERN_CEILING) ab.push(`server/adblock_rules.mjs: toScopedWebView2Patterns emitted ${pats.length} patterns (cap ${ADBLOCK_PATTERN_CEILING})`);
    const bad = pats.filter((p) => !/^https:\/\/(\*\.)?[a-z0-9.-]+\.[a-z]{2,}\/\*$/.test(p) || /localhost|127\.0\.0\.1|::1/.test(p));
    if (bad.length) ab.push(`server/adblock_rules.mjs: unscoped / loopback patterns ${bad.slice(0, 3).join(", ")}`);
  } catch (e) { ab.push(`server/adblock_rules.mjs: could not load (${e?.message || e})`); }
  out.push(verdict("gpu_surface:adblock-filters-scoped", ab, `cap ${cap}, scoped + non-blocking`));
  return out;
}
