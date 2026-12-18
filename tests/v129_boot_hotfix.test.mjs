// v1.2.9 boot hotfix + transparent honeycomb jigsaw window assembly regression suite.
// v1.2.8 shipped a startup crash: `createSettings({ … pickFolder: IN_SHELL ? … })` ran during module evaluation ~1,700
// lines ABOVE `const IN_SHELL = …`, so app.js died with "ReferenceError: Cannot access 'IN_SHELL' before
// initialization" and the window stayed blank below the titlebar. This suite guards it three ways:
//   1. static: IN_SHELL / shellIpc / shellInvoke are declared before every use in web/app.js,
//   2. static: scripts/tdz_audit.mjs finds ZERO temporal-dead-zone reads in every web/**/*.js module (and the auditor
//      itself is proven to catch the v1.2.8 bug and the other TDZ shapes),
//   3. real boot: headless Chrome / Edge loads "/" WITHOUT ?noReveal=1 (as a plain browser AND with a mocked desktop
//      shell) and requires 0 uncaught exceptions, 0 console errors, no opaque reveal cover anywhere in the page, exactly
//      one `main_painted` signal to the shell, >= 6 dock panes and a visible, populated workspace.
// Plus the v1.2.9 jigsaw (web/reveal.html + web/reveal.js + src-tauri/src/lib.rs): randomized delays / speeds /
// vectors, real 1:1 image slices, a 100 % transparent background, a pixel-identical final frame, `reveal_done`, every
// fallback path (reduced motion, ?noReveal=1, missing frame) and the cloak / CapturePreview / uncloak wiring in Rust.
// Fully offline: synthetic demo server on 127.0.0.1, throwaway data folders, zero npm dependencies.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditSource, auditFiles, webModules } from "../scripts/tdz_audit.mjs";
import { bootProbe, bootChecks, findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { revealProbe, MEASURE_JS } from "../scripts/reveal_probe.mjs";
import { JIGSAW, rng, buildPieces, pieceState, timelineMs } from "../web/reveal.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const lineOf = (src, idx) => src.slice(0, idx).split("\n").length;

describe("v1.2.9 static: boot environment is declared before any top-level use", () => {
  const app = read("web", "app.js");
  const code = app.replace(/^\s*\/\/.*$/gm, "").replace(/ \/\/ [^"'`\n]*$/gm, ""); // full-line + trailing comments

  test("IN_SHELL / shellIpc / shellInvoke are declared before their first use anywhere in web/app.js", () => {
    for (const name of ["shellIpc", "IN_SHELL", "shellInvoke"]) {
      const decl = code.search(new RegExp(`^const ${name} = `, "m"));
      assert.ok(decl > 0, `${name} declared at top level`);
      assert.equal(code.match(new RegExp(`^const ${name} = `, "gm")).length, 1, `${name} declared exactly once`);
      const firstUse = code.search(new RegExp(`(?<![\\w$.])${name}(?![\\w$])`));
      assert.equal(firstUse, decl + "const ".length, `first code use of ${name} (line ${lineOf(code, firstUse)}) is its declaration (line ${lineOf(code, decl)})`);
    }
  });

  test("…and before the main_painted signal, the first eager factory call and createSettings", () => {
    const at = (re) => { const i = app.search(re); assert.ok(i > 0, String(re)); return i; };
    const inShell = at(/^const IN_SHELL = /m);
    assert.ok(inShell < at(/^function signalMainPainted\(/m), "before signalMainPainted");
    assert.ok(inShell < at(/^setTimeout\(\(\) => signalMainPainted\("fallback"\), MAIN_PAINTED_FALLBACK_MS\);/m), "before the fallback timer");
    assert.ok(inShell < at(/^const metricsWidget = createMetricsWidget\(/m), "before the first eager factory call");
    assert.ok(inShell < at(/^const settings = createSettings\(\{/m), "before createSettings (the v1.2.8 crash site)");
    // the v1.2.8 crash-site expression is still there and now safe
    assert.match(app, /pickFolder: IN_SHELL \? \(title\) => pickSyncFolder\(title\) : null,/);
  });

  test("the main_painted signal is fully defensive: it can never throw out, block or blank the page", () => {
    const fn = app.slice(app.indexOf("function signalMainPainted(reason) {"), app.indexOf("function afterFirstPaint()"));
    assert.match(fn, /^function signalMainPainted\(reason\) \{\n {2}try \{/, "whole body inside try");
    assert.match(fn, /\.catch\(\(\) => \{\}\);/, "a rejected IPC call is swallowed");
    assert.match(fn, /mainPaintedSent = true;/, "one-shot");
    assert.doesNotMatch(app, /hexRevealCanvas|hexReveal\(|hivemindReveal/, "no opaque in-page cover / reveal any more");
    assert.doesNotMatch(read("web", "index.html"), /<canvas id="hexRevealCanvas"/);
  });
});

describe("v1.2.9 static TDZ audit (scripts/tdz_audit.mjs)", () => {
  test("ZERO temporal-dead-zone reads in every web/**/*.js module", () => {
    const files = webModules(ROOT);
    assert.ok(files.length >= 40, `audited ${files.length} modules`);
    assert.ok(files.some((f) => /[\\/]web[\\/]reveal\.js$/.test(f)), "web/reveal.js is audited too");
    for (const r of auditFiles(files)) {
      const rel = path.relative(ROOT, r.file).replace(/\\/g, "/");
      assert.equal(r.error, undefined, `${rel}: ${r.error}`);
      assert.deepEqual(r.findings.map((f) => `${rel}:${f.useLine} reads ${f.name} (declared ${f.declLine}) via ${f.via}`), [], rel);
    }
  });

  test("the auditor catches the exact v1.2.8 crash (eager object-literal argument reading a later const)", () => {
    const v128 = "const settings = createSettings({\n  windowCtl: { inShell: () => IN_SHELL },\n  pickFolder: IN_SHELL ? (t) => pick(t) : null,\n});\nfunction later() { return IN_SHELL; }\nconst shellIpc = window.__TAURI_INTERNALS__?.invoke ? window.__TAURI_INTERNALS__ : null;\nconst IN_SHELL = Boolean(shellIpc);\n";
    assert.deepEqual(auditSource(v128).map((f) => [f.name, f.useLine, f.declLine]), [["IN_SHELL", 3, 7]], "only the eager read on line 3 (the arrow on line 2 and later() are deferred)");
  });

  test("the auditor catches every eager TDZ shape and stays quiet on deferred code", () => {
    const bad = {
      shorthand: "make({ X });\nconst X = 1;",
      template: "const s = `v${X}`;\nconst X = 1;",
      iife: "(function f() { use(X); })();\nconst X = 1;",
      arrowIife: "(() => use(X))();\nconst X = 1;",
      syncCallback: "[1].forEach((i) => use(X));\nconst X = 1;",
      promiseExecutor: "new Promise((r) => r(X));\nconst X = 1;",
      hoistedCall: "boot();\nfunction boot() { helper(); }\nfunction helper() { return X; }\nconst X = 1;",
      constFnCall: "const g = () => X;\ng();\nconst X = 1;",
      topLevelBlock: "if (ok) { use(X); }\nlet X = 1;",
      classDecl: "new Foo();\nclass Foo {}",
    };
    for (const [k, src] of Object.entries(bad)) assert.ok(auditSource(src).length >= 1, `${k} must be reported`);
    const good = {
      deferred: "onclick = () => X;\nsetTimeout(() => X, 0);\nfunction later() { return X; }\nconst X = 1;\nlater();",
      keysAndProps: "const Y = 2;\nmake({ X: 1 }); a.X; a?.X; const o = { b: c ? Y : 0, X: 3 };\nconst X = 1;",
      shadowed: "run();\nfunction run() { const X = 5; return X; }\nconst X = 1;",
      params: "function f(a, { X = null } = {}) { return X; }\nconst X = 1;",
      regexAndDivision: "const r = /[}{`$]/g; const t = 1 / 2 / 3;\nconst X = 1;",
      classBody: "class A { m() { return X; } f = X; }\nconst X = 1;",
    };
    for (const [k, src] of Object.entries(good)) assert.deepEqual(auditSource(src), [], `${k} must stay clean`);
  });
});

// ------------------------------------------------------------------ real headless-browser boot
const BROWSER = findBrowser();
describe("v1.2.9 real boot in headless Chrome WITHOUT ?noReveal=1", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo = null; let threadId = null;
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service", "design-system"] }, serverOptions: { requireAuth: true } });
    const { store } = demo.app;
    threadId = Object.values(store.state.threads || {}).find((t) => (store.state.messages[t.id] || []).length)?.id || null;
  });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  const expectClean = (r, opts) => {
    const failed = bootChecks(r, opts).filter((c) => !c.ok).map((c) => c.what);
    assert.deepEqual(failed, [], failed.join("\n"));
  };

  test("desktop shell (mocked Tauri IPC + REVEAL_INIT_JS): main_painted sent once (motion: true), 0 exceptions / console errors, >= 6 panes", { timeout: 90_000 }, async () => {
    const r = await bootProbe({ baseUrl: demo.url, token: demo.app.accessToken, shell: true, threadId, browserPath: BROWSER });
    expectClean(r, { needChat: Boolean(threadId), shell: true });
    assert.equal(r.mainPainted.reason, "painted", "sent after the first real render (not by a fallback timer)");
    assert.ok(r.shellCalls.length > 1, `IN_SHELL branches executed (shell IPC calls: ${r.shellCalls.join(", ")})`);
  });

  test("plain browser (no shell): no cover, no shell call, the workspace loads", { timeout: 90_000 }, async () => {
    const r = await bootProbe({ baseUrl: demo.url, token: demo.app.accessToken, shell: false, threadId, browserPath: BROWSER });
    expectClean(r, { needChat: Boolean(threadId) });
    assert.deepEqual(r.shellCalls, []);
  });

  test("prefers-reduced-motion: main_painted says motion: false (the shell then just uncloaks), app boots normally", { timeout: 90_000 }, async () => {
    const r = await bootProbe({ baseUrl: demo.url, token: demo.app.accessToken, shell: true, browserPath: BROWSER, reducedMotion: true });
    expectClean(r, { shell: true, motion: false });
  });

  test("a frozen frame clock (requestAnimationFrame never fires): the timer still sends main_painted, app boots", { timeout: 90_000 }, async () => {
    const r = await bootProbe({ baseUrl: demo.url, token: demo.app.accessToken, shell: true, browserPath: BROWSER, prelude: "window.requestAnimationFrame = function () { return 0; };" });
    expectClean(r, { shell: true });
    assert.equal(r.mainPainted.reason, "painted-timer");
  });
});

// ------------------------------------------------------------------ v1.2.9 jigsaw: pure geometry + randomness
describe("v1.2.9 jigsaw pieces (web/reveal.js, pure functions)", () => {
  const W = 1440, H = 900;
  const pieces = buildPieces(W, H, rng(42));
  test("config matches the spec: ~54-62 px hexes, 0.8 px overlap, 0-520 ms delays, 320-600 ms flights, 140-420 px, ±26°, 0.65-0.86, #ffd45a / 160 ms glint", () => {
    assert.ok(JIGSAW.radius >= 54 && JIGSAW.radius <= 62);
    assert.equal(JIGSAW.overlap, 0.8);
    assert.deepEqual([JIGSAW.delayMs, JIGSAW.flightMs, JIGSAW.distancePx, JIGSAW.rotateDeg, JIGSAW.scale], [[0, 520], [320, 600], [140, 420], 26, [0.65, 0.86]]);
    assert.equal(JIGSAW.glint, "#ffd45a"); assert.equal(JIGSAW.glintMs, 160);
    assert.ok(Object.isFrozen(JIGSAW));
  });
  test("the honeycomb covers every pixel of the window (no hole, edges included)", () => {
    const R = JIGSAW.radius, hw = Math.sqrt(3) * R;
    // point-in-pointy-top-hexagon test
    const inHex = (px, py, c) => { const dx = Math.abs(px - c.x), dy = Math.abs(py - c.y); return dx <= hw / 2 + 1e-9 && dy <= R - dx / Math.sqrt(3) + 1e-9; };
    for (let y = 0; y <= H; y += 7) for (let x = 0; x <= W; x += 7) assert.ok(pieces.some((c) => inHex(x, y, c)), `pixel ${x},${y} uncovered`);
    assert.ok(pieces.length > 120 && pieces.length < 260, `${pieces.length} pieces`);
  });
  test("every piece gets its OWN random delay, speed, direction, distance, rotation and scale (within range, really varied)", () => {
    const spread = (k) => { const v = pieces.map((p) => p[k]); return [Math.min(...v), Math.max(...v), new Set(v.map((x) => x.toFixed(6))).size]; };
    const checks = { delay: [0, 520], flight: [320, 600], distance: [140, 420], scale0: [0.65, 0.86] };
    for (const [k, [lo, hi]] of Object.entries(checks)) {
      const [mn, mx, uniq] = spread(k);
      assert.ok(mn >= lo && mx <= hi, `${k} in [${lo}, ${hi}]: ${mn}..${mx}`);
      assert.ok(mx - mn > (hi - lo) * 0.8, `${k} spans its range (${mn}..${mx})`);
      assert.ok(uniq > pieces.length * 0.95, `${k} is random per piece`);
    }
    const rots = pieces.map((p) => (p.rot * 180) / Math.PI);
    assert.ok(Math.min(...rots) >= -26 && Math.max(...rots) <= 26 && Math.min(...rots) < -20 && Math.max(...rots) > 20, "rotation ±26°");
    const quadrants = new Set(pieces.map((p) => `${Math.sign(p.dx)}${Math.sign(p.dy)}`));
    assert.equal(quadrants.size, 4, "pieces fly in from every direction");
    for (const p of pieces) assert.ok(Math.abs(Math.hypot(p.dx, p.dy) - p.distance) < 1e-6);
  });
  test("seeded runs are reproducible, unseeded runs differ", () => {
    assert.deepEqual(buildPieces(W, H, rng(7)), buildPieces(W, H, rng(7)));
    assert.notDeepEqual(buildPieces(W, H, rng(7)), buildPieces(W, H, rng(8)));
    assert.notDeepEqual(buildPieces(W, H), buildPieces(W, H));
  });
  test("flight: invisible before its delay, fades in, eases into the EXACT slot (offset 0, rotation 0, scale 1), then a 160 ms golden glint", () => {
    const pc = pieces[17];
    const before = pieceState(pc, pc.delay - 1); assert.equal(before.started, false); assert.equal(before.alpha, 0);
    const start = pieceState(pc, pc.delay + 0.001);
    assert.ok(Math.abs(Math.hypot(start.ox, start.oy) - pc.distance) < 1, "starts its full distance away");
    assert.ok(Math.abs(start.rot - pc.rot) < 1e-3 && Math.abs(start.scale - pc.scale0) < 1e-3 && start.alpha < 0.01);
    const mid = pieceState(pc, pc.delay + pc.flight / 2);
    assert.ok(mid.alpha > 0.9 && Math.hypot(mid.ox, mid.oy) < pc.distance / 4, "eased (most of the way in at half time)");
    const end = pieceState(pc, pc.delay + pc.flight);
    assert.deepEqual([end.landed, end.ox, end.oy, end.rot, end.scale, end.alpha, end.glint], [true, 0, 0, 0, 1, 1, 1]);
    assert.ok(Math.abs(pieceState(pc, pc.delay + pc.flight + 80).glint - 0.5) < 1e-9, "glint fades linearly");
    assert.equal(pieceState(pc, pc.delay + pc.flight + 160).glint, 0);
    const total = timelineMs(pieces);
    assert.ok(total <= 520 + 600 + 160 && total > 900, `timeline ${total} ms`);
    for (const p of pieces) assert.equal(pieceState(p, total).landed, true);
  });
});

// ------------------------------------------------------------------ v1.2.9 jigsaw: real headless browser
describe("v1.2.9 jigsaw in headless Chrome (web/reveal.html, mocked shell IPC)", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo = null;
  before(async () => { demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] } }); });
  after(async () => { try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });
  const clean = (r) => { assert.deepEqual(r.exceptions, []); assert.deepEqual(r.consoleErrors, []); assert.ok(r.profileRemoved, "temp profile removed"); };

  test("mid-flight (45 %): pieces fly over a 100 % transparent window; landed pieces carry their exact 1:1 slice; flying ones are displaced", { timeout: 90_000 }, async () => {
    const r = await revealProbe({ baseUrl: demo.url, query: "?seed=129&freeze=0.45", waitDone: false, waitFrozen: true, measure: MEASURE_JS, browserPath: BROWSER });
    clean(r);
    const m = r.measure;
    assert.deepEqual([m.htmlBg, m.bodyBg, m.canvasBg], ["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"], "transparent page + canvas");
    assert.ok(m.transparentShare > 0.08, `desktop shows through the gaps (${(m.transparentShare * 100).toFixed(1)} % fully transparent)`);
    assert.ok(m.opaqueShare > 0.3, `real pieces drawn (${(m.opaqueShare * 100).toFixed(1)} % opaque)`);
    assert.equal(r.state.phase, "frozen"); assert.ok(r.state.landed > 0 && r.state.landed < r.state.pieces, `${r.state.landed}/${r.state.pieces} landed`);
    assert.ok(m.landedChecked >= 3 && m.landedExact === m.landedChecked, `landed pieces pixel-exact: ${m.landedExact}/${m.landedChecked}`);
    assert.ok(m.flyingChecked >= 10 && m.flyingDisplaced === m.flyingChecked, `flying pieces away from their slot: ${m.flyingDisplaced}/${m.flyingChecked}`);
    assert.deepEqual(r.shellCalls, ["reveal_frame_data"], "frame fetched once, not done yet");
    assert.ok(r.state.stats.distinct > 200, "a real, non-blank frame");
  });

  for (const dpr of [1, 1.5]) {
    test(`full run at ${dpr}x DPI: assembled canvas is PIXEL-IDENTICAL to the captured frame, then reveal_done({ ok: true }) exactly once`, { timeout: 90_000 }, async () => {
      const t0 = Date.now();
      const r = await revealProbe({ baseUrl: demo.url, dpr, measure: MEASURE_JS, browserPath: BROWSER });
      clean(r);
      assert.equal(r.done.ok, true); assert.equal(r.done.reason, "assembled");
      assert.deepEqual([r.measure.canvasW, r.measure.canvasH], [Math.round(1440 * dpr), Math.round(900 * dpr)], "1:1 device pixels");
      assert.equal(r.measure.diffPixels, 0); assert.equal(r.measure.identical, true);
      assert.deepEqual(r.shellCalls, ["reveal_frame_data", "reveal_done"]);
      assert.equal(r.shellArgs.reveal_done[0].info.ok, true);
      assert.ok(Date.now() - t0 < 60_000);
    });
  }

  test("prefers-reduced-motion: no animation, reveal_done({ ok: false }) at once (the shell uncloaks main)", { timeout: 90_000 }, async () => {
    const r = await revealProbe({ baseUrl: demo.url, reducedMotion: true, browserPath: BROWSER });
    clean(r);
    assert.deepEqual([r.done.ok, r.done.reason], [false, "reduced-motion"]);
    assert.deepEqual(r.shellCalls, ["reveal_done"], "never even fetches the frame");
  });

  test("?noReveal=1 and a missing frame: reveal_done({ ok: false }) at once, never stuck", { timeout: 90_000 }, async () => {
    const a = await revealProbe({ baseUrl: demo.url, query: "?noReveal=1", browserPath: BROWSER });
    clean(a); assert.deepEqual([a.done.ok, a.done.reason], [false, "reduced-motion"]);
    const b = await revealProbe({ baseUrl: demo.url, frameJs: null, browserPath: BROWSER });
    clean(b); assert.equal(b.done.ok, false); assert.match(b.done.reason, /^(no-frame|load-error)$/);
    assert.ok(b.shellCalls.includes("reveal_done"));
  });
});

// ------------------------------------------------------------------ v1.2.9 jigsaw: shell wiring (static)
describe("v1.2.9 jigsaw shell wiring (src-tauri, web/reveal.*)", () => {
  const lib = read("src-tauri", "src", "lib.rs"); const html = read("web", "reveal.html"); const js = read("web", "reveal.js");
  const conf = JSON.parse(read("src-tauri", "tauri.conf.json"));
  test("main is cloaked (DWMWA_CLOAK) + shown, captured with CapturePreview(PNG) into an in-memory stream, never transparent", () => {
    assert.match(lib, /DwmSetWindowAttribute\(hwnd, DWMWA_CLOAK, /);
    assert.match(lib, /core\.CapturePreview\(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler\)/);
    assert.match(lib, /SHCreateMemStream\(None\)/, "in-memory IStream");
    const cap = lib.slice(lib.indexOf("fn capture_preview_png("), lib.indexOf("fn spawn_reveal("));
    assert.doesNotMatch(cap, /std::fs::|File::create|temp_dir/, "zero temp files");
    assert.match(cap, /b\.starts_with\(b"\\x89PNG\\r\\n\\x1a\\n"\)/, "only a real PNG is accepted");
    assert.equal(conf.app.windows.find((w) => w.label === "main").transparent, undefined);
  });
  test("one-shot frame hand-off: reveal_frame_data returns raw bytes once (take()), reveal window only; frame dropped on finish", () => {
    assert.match(lib, /fn reveal_frame_data\(window: tauri::Window, shell: tauri::State<'_, Shell>\) -> Result<tauri::ipc::Response, String> \{\n {4}if window\.label\(\) != "reveal"/);
    assert.match(lib, /shell\.reveal_frame\.lock\(\)\.ok\(\)\.and_then\(\|mut g\| g\.take\(\)\)/);
    assert.match(lib, /\*g = None; \/\/ never keep the captured pixels around/);
  });
  test("temporary reveal window: transparent, borderless, shadowless, no taskbar, fixed size, at main's exact client bounds, below the topmost splash", () => {
    const sp = lib.slice(lib.indexOf("fn spawn_reveal("), lib.indexOf("fn finish_reveal("));
    for (const k of ['WebviewUrl::App("reveal.html".into())', ".transparent(true)", ".decorations(false)", ".shadow(false)", ".skip_taskbar(true)", ".resizable(false)", ".focused(false)", "main.inner_position()", "main.inner_size()", "PhysicalPosition::new(pos.x, pos.y)", "PhysicalSize::new(size.width, size.height)", "SWP_NOACTIVATE"]) assert.ok(sp.includes(k), k);
    assert.doesNotMatch(sp, /always_on_top\(true\)/, "never above the splash");
  });
  test("finish_reveal: idempotent; uncloak main, ~40 ms for DWM, then destroy the reveal window", () => {
    const f = lib.slice(lib.indexOf("fn finish_reveal("), lib.indexOf("fn start_jigsaw("));
    assert.match(lib, /const REVEAL_UNCLOAK_SETTLE: Duration = Duration::from_millis\(40\);/);
    assert.match(f, /if shell\.revealed\.swap\(true, Ordering::SeqCst\) \{\n {8}return;/);
    const order = ["set_cloak(&main, false)", "std::thread::sleep(REVEAL_UNCLOAK_SETTLE)", "reveal.destroy()"].map((k) => f.indexOf(k));
    assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), `order ${order}`);
    assert.match(lib, /fn reveal_done\(app: AppHandle, window: tauri::Window, info: Option<serde_json::Value>\) \{\n {4}if window\.label\(\) != "reveal"/);
  });
  test("every failure uncloaks main: no cloak / reduced motion / no paint signal / capture failure -> at once; hard failsafe otherwise", () => {
    assert.match(lib, /let jigsaw = cloaked && motion == Ok\(true\) && start_jigsaw\(&app, &main\);\n {4}if !jigsaw \{\n {8}finish_reveal\(&app\);/);
    assert.match(lib, /const PAINT_TIMEOUT: Duration = Duration::from_millis\(15000\);/);
    assert.match(lib, /const CAPTURE_TIMEOUT: Duration = Duration::from_millis\(2500\);/);
    assert.match(lib, /const REVEAL_FAILSAFE: Duration = Duration::from_millis\(4500\);/);
    assert.match(lib, /while !shell\.revealed\.load\(Ordering::SeqCst\) && reveal_t0\.elapsed\(\) < REVEAL_FAILSAFE/);
    assert.match(lib, /rx\.recv_timeout\(timeout\)\.ok\(\)\.flatten\(\)/, "capture can never hang");
  });
  test("commands registered + permitted (build.rs, invoke_handler, capability incl. the reveal window)", () => {
    const cap = JSON.parse(read("src-tauri", "capabilities", "default.json"));
    assert.ok(cap.webviews.includes("reveal"));
    for (const c of ["main_painted", "reveal_frame_data", "reveal_done"]) {
      assert.ok(read("src-tauri", "build.rs").includes(`"${c}",`), `build.rs ${c}`);
      assert.match(lib, new RegExp(`\\n {12}${c},\\n`), `invoke_handler ${c}`);
      assert.ok(cap.permissions.includes(`allow-${c.replace(/_/g, "-")}`), `capability ${c}`);
    }
  });
  test("reveal.html / reveal.js: transparent page, jigsaw canvas, clipped real-image slices, golden rim, never-stuck failsafe", () => {
    assert.match(html, /html, body \{[^}]*background: transparent; \}/); assert.match(html, /#jigsaw \{[^}]*background: transparent;[^}]*pointer-events: none; \}/);
    assert.match(html, /<canvas id="jigsaw" aria-hidden="true"><\/canvas>/); assert.match(html, /<script type="module" src="reveal\.js"><\/script>/);
    assert.match(js, /hexPath\(ctx, R \+ JIGSAW\.overlap\); ctx\.clip\(\);/, "each piece clipped to its hexagon");
    assert.match(js, /ctx\.drawImage\(img, ix, iy, iw, ih, ix - cx, iy - cy, iw, ih\)/, "its own 1:1 slice of the captured frame");
    assert.match(js, /if \(st\.landed\) ctx\.drawImage\(img, ix, iy, iw, ih, ix, iy, iw, ih\);/, "a landed slice sits at its exact integer pixel slot");
    assert.match(js, /g\.clearRect\(0, 0, IW, IH\); g\.drawImage\(img, 0, 0\);/, "the final frame is the untouched capture");
    assert.match(js, /ipc\.invoke\("reveal_done", \{ info \}\)/); assert.match(js, /ipc\.invoke\("reveal_frame_data"\)/);
    assert.match(js, /setTimeout\(\(\) => finish\(false, "failsafe"\), JIGSAW\.failsafeMs\)/);
    assert.match(js, /prefers-reduced-motion: reduce/);
    assert.doesNotMatch(js, /localStorage|fetch\([^)]*https?:/, "no persistence, no network");
  });
});

describe("v1.2.9 version, changelog, wiring, privacy", () => {
  test("version synced everywhere; CHANGELOG v1.2.9 hotfix entry; zero npm dependencies; suite wired into npm test", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.match(JSON.parse(read("src-tauri", "tauri.conf.json")).version, /^\d+\.\d+\.\d+$/);
    assert.match(read("src-tauri", "Cargo.toml"), /^version = "\d+\.\d+\.\d+"$/m);
    assert.match(read("src-tauri", "Cargo.lock"), /name = "hivemind-desktop"\r?\nversion = "\d+\.\d+\.\d+"/);
    assert.match(read("README.md"), /CHANGELOG\.md/);
    const log = read("CHANGELOG.md");
    assert.ok(log.indexOf("## v1.2.9") > 0 && log.indexOf("## v1.2.9") < log.indexOf("## v1.2.8"), "v1.2.9 is the newest entry");
    const v = log.slice(log.indexOf("## v1.2.9"), log.indexOf("## v1.2.8"));
    for (const must of ["Hotfix", "Cannot access 'IN_SHELL' before initialization", "blank", "headless browser", "honeycomb", "jigsaw", "transparent", "Aero Snap"]) assert.ok(v.includes(must), must);
    for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) assert.equal(pkg[k], undefined, k);
    assert.match(pkg.scripts.test, /tests\/v129_boot_hotfix\.test\.mjs/);
    assert.equal(pkg.scripts["check:tdz"], "node scripts/tdz_audit.mjs");
  });

  test("the probe never uses ?noReveal=1 and the proof screenshot is synthetic-only", () => {
    const probe = read("scripts", "boot_probe.mjs");
    assert.match(probe, /await S\("Page\.navigate", \{ url: `\$\{baseUrl\}\/\$\{token \? `#token=\$\{encodeURIComponent\(token\)\}` : ""\}` \}\);/, "navigates to plain / (+ #token only)");
    assert.equal((probe.match(/Page\.navigate/g) || []).length, 1, "exactly one navigation");
    assert.doesNotMatch(probe.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""), /(?:url|baseUrl|navigate)[^\n]*[?&]noReveal/, "no ?noReveal=1 in any URL the probe builds");
    assert.match(probe, /startDemo\(/, "--synthetic screenshots come from the demo server");
    assert.match(probe, /real state\.json byte-identical/, "--real-state verifies the real file is never written");
  });

  test("privacy: zero personal names, paths, handles or secrets in the v1.2.9 files", () => {
    const terms = new Set();
    const add = (val) => { const t = String(val || "").trim().toLowerCase(); if (t.length >= 3 && !/\s/.test(t) && !["user", "admin", "runner", "root", "owner", "test", "build"].includes(t)) terms.add(t); };
    try { add(os.userInfo().username); } catch { /* none */ }
    add(path.basename(os.homedir()));
    for (const f of ["web/app.js", "web/reveal.html", "web/reveal.js", "src-tauri/src/lib.rs", "scripts/tdz_audit.mjs", "scripts/boot_probe.mjs", "scripts/reveal_probe.mjs", "tests/v129_boot_hotfix.test.mjs", "CHANGELOG.md", "README.md"]) {
      const src = read(...f.split("/")).toLowerCase();
      for (const t of terms) assert.ok(!new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(src), `${f} contains a personal term`);
      assert.doesNotMatch(src, /[a-z]:\\users\\|\/home\/[a-z]|sk-ant-[a-z0-9]|ghp_[a-z0-9]{20}/, f);
    }
  });
});

describe("v1.2.9 softer splash hive audio (~1/3 of the v1.2.8 master gain, warmer top end)", () => {
  const js = read("web", "splash.js");
  const num = (re) => Number((js.match(re) || [])[1]);
  test("v1.2.12 whisper-quiet gains: master 0.008 + clip 0.006 (~73% below v1.2.11's 0.03 / 0.018), close flyby peak 0.35, dense multi-voice hum + flybys intact", () => {
    const hive = num(/const HIVE_GAIN = ([\d.]+);/), clip = num(/const CLIP_GAIN = ([\d.]+);/);
    assert.equal(hive, 0.008, `HIVE_GAIN ${hive} == 0.008`); assert.ok(hive <= 0.03 * 0.27, "HIVE_GAIN ~73% below 0.03");
    assert.equal(clip, 0.006, `CLIP_GAIN ${clip} == 0.006`); assert.ok(clip <= 0.018 * 0.34, "CLIP_GAIN ~67% below 0.018");
    assert.match(js, /\{ layer: "close", maxGain: 0\.35, ref: 140 \}/, "close flyby peak trimmed to 0.35");
    assert.match(js, /for \(let i = 0; i < 6; i\+\+\)/, "6 colony voices"); assert.match(js, /layer: "close"[\s\S]*layer: "mid"[\s\S]*layer: "far"/);
  });
  test("harsh high-frequency edge softened: bus high-shelf cut, lower colony + flyby low-pass ceilings", () => {
    assert.match(js, /soften\.type = "highshelf"; soften\.frequency\.value = 2400; soften\.gain\.value = -4;/);
    assert.match(js, /mix\.connect\(soften\)\.connect\(comp\);/);
    assert.match(js, /comp\.connect\(master\)\.connect\(ac\.destination\)/, "master strictly after the compressor");
    assert.ok(num(/colonyLp\.frequency\.value = (\d+);/) <= 720);
    assert.match(js, /v\.lp\.frequency\.setTargetAtTime\(500 \+ 3200 \* near \* near/);
  });
  test("CHANGELOG v1.2.9 notes the softer splash sound", () => {
    const v = read("CHANGELOG.md").split("## v1.2.8")[0];
    assert.ok(v.includes("Softer splash sound"));
  });
});
