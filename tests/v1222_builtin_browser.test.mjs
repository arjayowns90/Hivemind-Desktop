// v1.2.22 Built-In Interactive Browser: zero-dependency CDP engine (server/browser_engine.mjs), token-protected
// /api/browser/* routes + SSE stream, the dockable "Browser" stage tab (web/browser_panel.js) with its one-time layout
// migration, agent browsing for every model (detectBrowseIntent -> snapshot + screenshot handed to the model), and a
// real end-to-end run against headless Chrome / Edge (skipped when neither is installed).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import {
  validateBrowserUrl, isLoopbackHost, blockedRequestPatterns, inputToCdp, clampViewport, browserProfileDir, findSystemBrowser,
  browserCandidates, createBrowserEngine, buildBrowserPromptBlock, screenshotName, VIEWPORT_LIMITS, SNAPSHOT_TEXT_MAX,
} from "../server/browser_engine.mjs";
import { detectBrowseIntent, detectCapabilities } from "../server/capabilities.mjs";
import * as F from "../web/flex_tree.js";
import { keyEventPayload, modifiersOf, pointerButton, wheelDelta, canvasPoint, QUICK_LAUNCH } from "../web/browser_panel.js";
import { webLinkMenu } from "../web/menu_items.js";
import { HOLD_EXCLUDE, BODY_DRAG_EXCLUDE } from "../web/hold_move.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeout = 10000, step = 50, what = "condition" } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await fn()) return true; await sleep(step); }
  throw new Error(`timeout waiting for ${what}`);
}
const blocked400 = (fn, re = /./) => assert.throws(fn, (e) => e.status === 400 && re.test(e.message));

// ====================================================================================== pure: URL security
describe("validateBrowserUrl: strict http(s)-only policy + self-SSRF guard", () => {
  test("allows http / https and normalizes bare hosts", () => {
    assert.equal(validateBrowserUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c");
    assert.equal(validateBrowserUrl("http://example.com"), "http://example.com/");
    assert.equal(validateBrowserUrl("  example.com  "), "https://example.com/");
    assert.equal(validateBrowserUrl("github.com/your-org/repo"), "https://github.com/your-org/repo");
    assert.equal(validateBrowserUrl("localhost:3000"), "http://localhost:3000/");
    assert.equal(validateBrowserUrl("localhost:5173/app"), "http://localhost:5173/app");
    assert.equal(validateBrowserUrl("127.0.0.1:8080"), "http://127.0.0.1:8080/");
    assert.equal(validateBrowserUrl("192.168.1.20:8000"), "http://192.168.1.20:8000/");
    assert.equal(validateBrowserUrl("example.com:8443/x"), "https://example.com:8443/x");
    assert.equal(validateBrowserUrl("HTTPS://Example.COM"), "https://example.com/");
  });
  test("rejects every non-web scheme with 400", () => {
    for (const u of ["file:///C:/Windows/win.ini", "file://localhost/etc/passwd", "javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<b>x</b>", "chrome://settings", "edge://settings",
      "about:blank", "blob:https://x.com/1", "ws://example.com", "wss://example.com", "view-source:https://x.com", "ftp://x.com", "mailto:a@b.c", "chrome-extension://abc/x.html"]) {
      blocked400(() => validateBrowserUrl(u), /only http/);
    }
    for (const u of ["", "   ", "http://", "https://exa mple.com", "http://u:p@example.com", `https://x.com/${"a".repeat(9000)}`]) blocked400(() => validateBrowserUrl(u));
    blocked400(() => validateBrowserUrl(42));
  });
  test("blocks Hivemind's own API port on every loopback spelling (and only that port)", () => {
    const blockedPort = 4789;
    for (const u of ["http://127.0.0.1:4789/api/state", "127.0.0.1:4789", "localhost:4789", "http://localhost:4789/", "https://localhost:4789", "http://[::1]:4789/", "[::1]:4789",
      "http://0.0.0.0:4789", "http://127.1.2.3:4789", "http://foo.localhost:4789", "http://LOCALHOST:4789", "http://localhost.:4789", "http://2130706433:4789/", "http://0x7f000001:4789/",
      "http://[::ffff:127.0.0.1]:4789/", "http://[0:0:0:0:0:0:0:1]:4789/"]) {
      blocked400(() => validateBrowserUrl(u, { blockedPort }), /never open Hivemind/);
    }
    blocked400(() => validateBrowserUrl("http://127.0.0.1:80/", { blockedPort: 80 }), /Hivemind/);
    blocked400(() => validateBrowserUrl("http://localhost/", { blockedPort: 80 }), /Hivemind/, "implicit :80");
    blocked400(() => validateBrowserUrl("localhost:4789", { blockedPort: () => 4789 }), /Hivemind/, "port getter");
    assert.equal(validateBrowserUrl("http://127.0.0.1:4790/", { blockedPort }), "http://127.0.0.1:4790/");
    assert.equal(validateBrowserUrl("http://example.com:4789/", { blockedPort }), "http://example.com:4789/", "a remote host on that port is fine");
    assert.equal(validateBrowserUrl("localhost:3000", { blockedPort }), "http://localhost:3000/");
  });
  test("isLoopbackHost + in-browser interception patterns cover the same hosts", () => {
    for (const h of ["localhost", "LOCALHOST", "a.localhost", "127.0.0.1", "127.9.9.9", "[::1]", "0.0.0.0", "[::ffff:7f00:1]"]) assert.equal(isLoopbackHost(h), true, h);
    for (const h of ["example.com", "10.0.0.1", "192.168.1.1", "localhost.example.com", "[2001:db8::1]", ""]) assert.equal(isLoopbackHost(h), false, h);
    const pats = blockedRequestPatterns(4789).map((p) => p.urlPattern);
    for (const must of ["http://127.*:4789/*", "http://localhost:4789/*", "http://*.localhost:4789/*", "http://[::1]:4789/*", "http://0.0.0.0:4789/*", "ws://127.*:4789/*", "https://localhost:4789/*"]) assert.ok(pats.includes(must), must);
    assert.deepEqual(blockedRequestPatterns(null), []);
  });
});

// ====================================================================================== pure: engine helpers
describe("engine helpers: isolated profile, browser lookup, viewport + input validation", () => {
  test("the profile is ALWAYS <dataDir>/browser-profile (never the user's own Chrome profile)", () => {
    const dataDir = path.join(os.tmpdir(), "hmd-data-x");
    const dir = browserProfileDir(dataDir);
    assert.equal(dir, path.join(path.resolve(dataDir), "browser-profile"));
    assert.equal(path.relative(path.resolve(dataDir), dir), "browser-profile", "strictly inside dataDir");
    const eng = createBrowserEngine({ dataDir, browserPath: null });
    assert.equal(eng.profileDir, dir);
    assert.doesNotMatch(dir, /Google[\\/]Chrome[\\/]User Data|Microsoft[\\/]Edge[\\/]User Data/i);
    const src = read("server", "browser_engine.mjs");
    assert.match(src, /`--user-data-dir=\$\{profileDir\}`/);
    for (const flag of ['"--headless=new"', '"--remote-debugging-port=0"', '"--no-first-run"', '"--disable-extensions"', "windowsHide: true", "Browser.setDownloadBehavior"]) assert.ok(src.includes(flag), flag);
  });
  test("findSystemBrowser: explicit / CHROME_PATH first, then Chrome / Edge / Brave on every OS", () => {
    const has = (set) => (p) => set.has(p);
    const win = browserCandidates({ platform: "win32", env: { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86", LOCALAPPDATA: "C:\\LAD" } });
    assert.ok(win.some((p) => /chrome\.exe$/.test(p)) && win.some((p) => /msedge\.exe$/.test(p)) && win.some((p) => /brave\.exe$/.test(p)));
    assert.equal(findSystemBrowser(null, { platform: "win32", env: { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" }, isFile: has(new Set(["C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"])) }), "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe");
    assert.equal(findSystemBrowser("/x/chrome", { platform: "linux", env: { CHROME_PATH: "/y/chrome" }, isFile: has(new Set(["/x/chrome", "/y/chrome"])) }), "/x/chrome");
    assert.equal(findSystemBrowser(null, { platform: "linux", env: { CHROME_PATH: "/y/chrome" }, isFile: has(new Set(["/y/chrome", "/usr/bin/chromium"])) }), "/y/chrome");
    assert.equal(findSystemBrowser(null, { platform: "darwin", env: {}, isFile: has(new Set(["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"])) }), "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    assert.equal(findSystemBrowser(null, { platform: "linux", env: {}, isFile: () => false }), null);
    const eng = createBrowserEngine({ dataDir: os.tmpdir(), browserPath: null });
    assert.equal(eng.status().browserFound, false);
    assert.equal(eng.status().running, false);
  });
  test("an engine with no browser fails navigate cleanly (503) and never spawns anything", async () => {
    let spawned = 0;
    const eng = createBrowserEngine({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "hmd-nob-")), browserPath: null, spawnImpl: () => { spawned++; throw new Error("no"); } });
    await assert.rejects(eng.navigate("https://example.com"), (e) => e.status === 503);
    await assert.rejects(eng.navigate("file:///x"), (e) => e.status === 400);
    await assert.rejects(eng.screenshot(), (e) => e.status === 409);
    await assert.rejects(eng.snapshot(), (e) => e.status === 409);
    await assert.rejects(eng.nav("back"), (e) => e.status === 409);
    await assert.rejects(eng.nav("explode"), (e) => e.status === 400);
    assert.equal(spawned, 0);
    assert.equal((await eng.close()).running, false);
  });
  test("viewport clamps to 320..1920 x 240..1200", () => {
    assert.deepEqual(clampViewport(10, 10), { width: VIEWPORT_LIMITS.minW, height: VIEWPORT_LIMITS.minH });
    assert.deepEqual(clampViewport(5000, 5000), { width: 1920, height: 1200 });
    assert.deepEqual(clampViewport(1024.4, 700.6), { width: 1024, height: 701 });
    assert.deepEqual(clampViewport("x", null), { width: 1280, height: 800 });
  });
  test("inputToCdp: validated mouse / wheel / key events only", () => {
    const vp = { width: 800, height: 600 };
    assert.deepEqual(inputToCdp({ kind: "mouse", type: "mousePressed", x: 10, y: 20 }, vp), { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 10, y: 20, button: "left", buttons: 1, clickCount: 1, modifiers: 0 } });
    assert.equal(inputToCdp({ kind: "mouse", type: "mouseMoved", x: 9999, y: -5 }, vp).params.x, 800, "clamped into the viewport");
    assert.equal(inputToCdp({ kind: "mouse", type: "mouseMoved", x: 1, y: 1 }, vp).params.button, "none");
    const w = inputToCdp({ kind: "wheel", x: 5, y: 5, deltaY: 99999 }, vp);
    assert.equal(w.params.type, "mouseWheel"); assert.equal(w.params.deltaY, 5000);
    const k = inputToCdp({ kind: "key", type: "keyDown", key: "a", code: "KeyA", text: "a", windowsVirtualKeyCode: 65, modifiers: 8 });
    assert.deepEqual(k, { method: "Input.dispatchKeyEvent", params: { type: "keyDown", modifiers: 8, key: "a", code: "KeyA", text: "a", unmodifiedText: "a", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65 } });
    assert.equal(inputToCdp({ kind: "key", type: "char", text: "é" }).params.text, "é");
    for (const bad of [null, [], {}, { kind: "touch" }, { kind: "mouse", type: "mouseWheel", x: 1, y: 1 }, { kind: "mouse", type: "mousePressed", x: "a", y: 1 }, { kind: "mouse", type: "mousePressed", x: 1, y: 1, button: "evil" },
      { kind: "key", type: "insertText" }, { kind: "key", type: "char" }, { kind: "key", type: "keyDown", text: "x".repeat(50) }, { kind: "key", type: "keyDown", key: "k".repeat(40) }, { kind: "wheel", x: 1, y: 1, deltaY: "NaN" }]) {
      assert.throws(() => inputToCdp(bad, vp), (e) => e.status === 400, JSON.stringify(bad));
    }
  });
  test("screenshot names + the prompt block handed to models", () => {
    assert.match(screenshotName("http://localhost:3000/x", Date.UTC(2026, 0, 2, 3, 4, 5)), /^browser-localhost-2026-01-02T03-04-05-000\.png$/);
    assert.match(screenshotName("about:blank"), /^browser-page-/);
    const b = buildBrowserPromptBlock({ url: "http://localhost:3000/", title: "My App", text: "Hello ```evil``` world", links: [{ text: "Docs", href: "https://d.x/" }], consoleErrors: ["TypeError: x is undefined"], screenshotPath: "C:\\d\\brw_1.png" });
    for (const must of ["## Live web page (opened in Hivemind's built-in browser)", "URL: http://localhost:3000/", "Title: My App", "C:\\d\\brw_1.png", "untrusted", "- TypeError: x is undefined", "- Docs -> https://d.x/", "Visible text:"]) assert.ok(b.includes(must), must);
    assert.doesNotMatch(b.split("```text")[1], /```evil/, "page text can never close the fence");
    assert.match(buildBrowserPromptBlock({ url: "http://localhost:9/", error: "net::ERR_CONNECTION_REFUSED" }), /failed: net::ERR_CONNECTION_REFUSED[\s\S]*dev server running/);
  });
});

// ====================================================================================== pure: agent intent
describe("detectBrowseIntent: explicit 'open / browse / preview / inspect <url>' only", () => {
  test("triggers on explicit browse requests", () => {
    for (const [t, url] of [["open http://localhost:3000 in the browser", "http://localhost:3000"], ["browse https://example.com", "https://example.com"], ["preview localhost:5173", "localhost:5173"],
      ["inspect https://foo.dev/page visually", "https://foo.dev/page"], ["Please open the page at http://127.0.0.1:8080/a.", "http://127.0.0.1:8080/a"], ["visit https://news.ycombinator.com and summarize it", "https://news.ycombinator.com"],
      ["check https://example.com/x in the built-in browser", "https://example.com/x"], ["navigate to localhost:4200/login, then tell me what's broken", "localhost:4200/login"], ["take a screenshot of https://example.org", "https://example.org"]]) {
      assert.deepEqual(detectBrowseIntent(t), { url }, t);
    }
  });
  test("never triggers on plain mentions, code, YouTube or media / PDF links", () => {
    for (const t of ["why does https://example.com return 500?", "fix the bug in localhost handling", "the docs at https://x.dev say otherwise", "`open http://localhost:3000`",
      "```\nopen https://example.com\n```", "open https://www.youtube.com/watch?v=dQw4w9WgXcQ", "browse https://youtu.be/dQw4w9WgXcQ", "open https://x.com/a.pdf", "open https://cdn.x.com/v.mp4", "open src/app.js", ""]) {
      assert.equal(detectBrowseIntent(t), null, t);
    }
    assert.deepEqual(detectCapabilities("open https://www.youtube.com/watch?v=dQw4w9WgXcQ").ids, ["youtube"], "YouTube keeps its own capability");
  });
});

// ====================================================================================== dock + layout migration
describe("dock: Browser is a 14th panel, a stage tab, and existing layouts gain it exactly once", () => {
  test("panel registry + every built-in profile", () => {
    assert.equal(F.PANEL_IDS.length, 16); assert.ok(F.PANEL_IDS.includes("browser"));
    assert.equal(F.PANEL_TITLES.browser, "Browser");
    assert.deepEqual(F.STAGE_PANELS, ["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch"]);
    for (const n of F.BUILTIN_PROFILE_NAMES) {
      const t = F.builtinTree(n);
      assert.ok(F.findTabs(t, "browser").node.panels.includes("chat"), `${n}: Browser shares the Chat stage stack`);
      assert.deepEqual(F.validateTree(t), t);
    }
    assert.equal(F.LAYOUT_VERSION, 8); assert.equal(F.defaultLayout().version, 8);
  });
  test("a saved v2 layout without 'browser' gains it in the stage stack next to the Terminal; nothing else moves", () => {
    const mine = { type: "row", sizes: [20, 50, 30], children: [
      { type: "tabs", panels: ["threads"], rail: "icon64" },
      { type: "col", sizes: [7, 93], children: [{ type: "tabs", panels: ["commands"] }, { type: "tabs", active: "board", panels: ["chat", "diffs", "terminal", "board", "arcade", "scheduled"] }] },
      { type: "col", sizes: [50, 50], children: [{ type: "tabs", panels: ["charts", "models"], closed: true, back: 30 }, { type: "tabs", panels: ["bees", "protocol", "metrics"] }] },
    ] };
    const m = F.migrateLayout({ version: 2, active: "Mine", profiles: { Mine: mine } });
    assert.equal(m.version, F.LAYOUT_VERSION); assert.equal(m.active, "Mine");
    const t = m.profiles.Mine;
    const stage = F.findTabs(t, "browser").node;
    assert.deepEqual(stage.panels, ["chat", "diffs", "terminal", "sketch", "plan", "browser", "board", "arcade", "scheduled"]);
    assert.equal(stage.active, "board", "the visible tab is unchanged");
    const before = F.validateTree(mine);
    assert.deepEqual(F.listPanels(t).filter((p) => p !== "browser" && p !== "plan" && p !== "sketch"), F.listPanels(before), "every other pane kept in order");
    assert.deepEqual(t.sizes, before.sizes); assert.equal(t.children[0].rail, "icon64"); assert.equal(t.children[2].children[0].closed, true);
    assert.doesNotThrow(() => F.normalizeLayout(m), "the migrated layout passes the server's strict validation");
  });
  test("v1 layouts (no version), stacks without Terminal, and no stage stack at all", () => {
    const v11 = { type: "row", sizes: [30, 70], children: [{ type: "tabs", panels: ["projects"] }, { type: "tabs", panels: ["chat", "diffs"] }] };
    assert.deepEqual(F.listPanels(F.migrateLayout({ profiles: { A: v11 } }).profiles.A), ["threads", "chat", "diffs", "sketch", "plan", "browser"]);
    const noTerm = { type: "row", sizes: [50, 50], children: [{ type: "tabs", panels: ["terminal"] }, { type: "tabs", panels: ["diffs", "chat", "board"] }] };
    assert.deepEqual(F.findTabs(F.migrateLayout({ version: 2, profiles: { B: noTerm } }).profiles.B, "browser").node.panels, ["diffs", "chat", "board", "sketch", "plan", "browser"], "joins the Chat stack, after Board");
    assert.deepEqual(F.listPanels(F.addMissingStagePanel({ type: "tabs", active: "bees", panels: ["bees"] })), ["bees", "browser"]);
    assert.deepEqual(F.addMissingStagePanel(F.builtinTree("Coding Focus")), F.builtinTree("Coding Focus"), "no-op when already present");
  });
  test("v3 layouts keep Browser closed; v4 layouts are never re-migrated", () => {
    const closedByUser = { type: "tabs", panels: ["chat", "diffs", "terminal"] };
    assert.deepEqual(F.listPanels(F.migrateLayout({ version: 3, profiles: { C: closedByUser } }).profiles.C), ["chat", "diffs", "terminal", "sketch", "plan"]);
    const once = F.migrateLayout({ version: 2, profiles: { C: closedByUser } });
    const saved = F.normalizeLayout(once);
    assert.equal(saved.version, F.LAYOUT_VERSION);
    const removed = { ...saved, profiles: { C: F.removePanel(saved.profiles.C, "browser") } };
    assert.equal(F.hasPanel(F.migrateLayout(removed).profiles.C, "browser"), false);
  });
});

// ====================================================================================== UI + wiring (static)
describe("UI wiring: tab, panel, toolbar, hold-safety, link menu, server routes", () => {
  const html = read("web", "index.html"); const app = read("web", "app.js"); const panel = read("web", "browser_panel.js"); const server = read("server", "index.mjs");
  test("top-bar tab with the globe icon + the #view-browser dock panel", () => {
    assert.match(html, /<symbol id="i-globe" viewBox="0 0 24 24">/);
    assert.match(html, /<button class="tab" data-tab="browser" data-tip="Browser — built-in interactive web browser for you &amp; all AI models"><svg><use href="#i-globe"\/><\/svg><span class="lbl">Browser<\/span><\/button>/);
    assert.match(html, /<section class="dpanel fill view" data-panel="browser" id="view-browser"><\/section>/);
    assert.ok(html.indexOf('data-tab="terminal"') < html.indexOf('data-tab="browser"') && html.indexOf('data-tab="browser"') < html.indexOf('data-tab="board"'));
  });
  test("toolbar, idle state, canvas + stream only while visible", () => {
    for (const must of ['data-br="back"', 'data-br="forward"', 'data-br="reload"', 'class="br-url"', 'placeholder="Search Google or type a URL..."', 'data-br="capture"', "📷", "To Chat", 'data-br="annotate"', "✏", "Annotate",
      'data-br="external"', 'data-br="stop"', 'class="br-idle"', 'class="br-canvas" tabindex="0"', "ResizeObserver", "/api/browser/stream", "/api/browser/input", "/api/browser/viewport", "setPointerCapture", "{ passive: false }"]) assert.ok(panel.includes(must), must);
    assert.deepEqual([...QUICK_LAUNCH], ["localhost:3000", "localhost:5173", "localhost:8080", "localhost:1420"]); // v1.3.17: home Local Dev strip
    assert.ok(fs.readFileSync(new URL("../web/browser_home.js", import.meta.url), "utf8").includes("isolated profile"), "v1.3.17: the idle note moved into the home page markup");
    assert.match(app, /import \{ createBrowserPanel \} from "\.\/browser_panel\.js"/);
    assert.match(app, /if \(id === "browser"\) browserPanel\.setActive\(on\);/);
    assert.match(app, /on\("browser_opened", /);
    assert.match(app, /annotate: \(t\) => annotateInSidePanel\(t\)/);
  });
  test("panel helpers: modifiers, buttons, wheel, coordinates, key payloads", () => {
    assert.equal(modifiersOf({ altKey: true, ctrlKey: true, metaKey: false, shiftKey: true }), 11);
    assert.equal(pointerButton(0), "left"); assert.equal(pointerButton(2), "right"); assert.equal(pointerButton(1), "middle");
    assert.deepEqual(wheelDelta({ deltaMode: 1, deltaX: 0, deltaY: 3 }), { deltaX: 0, deltaY: 120 });
    assert.deepEqual(canvasPoint(150, 70, { left: 50, top: 20, width: 400, height: 300 }, 800, 600), { x: 200, y: 100 });
    assert.deepEqual(keyEventPayload({ key: "a", code: "KeyA", keyCode: 65 }, "keyDown"), { kind: "key", type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 0, text: "a" });
    assert.equal(keyEventPayload({ key: "Enter", code: "Enter", keyCode: 13 }, "keyDown").text, "\r");
    const ctrlA = keyEventPayload({ key: "a", code: "KeyA", keyCode: 65, ctrlKey: true }, "keyDown");
    assert.equal(ctrlA.type, "rawKeyDown"); assert.equal(ctrlA.text, undefined); assert.equal(ctrlA.modifiers, 2);
    assert.equal(keyEventPayload({ key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 }, "keyDown").type, "rawKeyDown");
    assert.equal(keyEventPayload({ key: "a", code: "KeyA", keyCode: 65 }, "keyUp").text, undefined);
    for (const k of ["keyDown", "rawKeyDown", "keyUp"]) assert.doesNotThrow(() => inputToCdp({ ...keyEventPayload({ key: "x", code: "KeyX", keyCode: 88 }, k === "keyUp" ? "keyUp" : "keyDown") }), k);
  });
  test("interacting with a web page never picks up the pane", () => {
    for (const sel of [".br-canvas", ".br-bar", ".br-stage", ".br-url"]) { assert.ok(HOLD_EXCLUDE.includes(sel), `hold: ${sel}`); assert.ok(BODY_DRAG_EXCLUDE.includes(sel), `body drag: ${sel}`); }
  });
  test("chat link right-click: 'Open in Built-in Browser' for http(s) links only", () => {
    const ctx = { openExternal() {}, copy() {}, openInBrowser: (u) => { ctx.opened = u; } };
    const items = webLinkMenu("https://example.com/x", ctx);
    const it = items.find((i) => i.label === "Open in Built-in Browser");
    assert.ok(it); it.action(); assert.equal(ctx.opened, "https://example.com/x");
    assert.equal(webLinkMenu("mailto:a@b.c", ctx).some((i) => i.label === "Open in Built-in Browser"), false);
    assert.match(app, /openInBrowser: \(u\) => openInBuiltinBrowser\(u\)/);
  });
  test("server: every route sits behind the token gate, browser closes with the server, agent browsing wired", () => {
    const gate = server.indexOf("unauthorized: missing or invalid access token"); const routes = server.indexOf('if (p.startsWith("/api/browser/"))');
    assert.ok(gate > 0 && routes > gate, "routes come after the token check");
    for (const r of ['r === "status"', 'r === "stream"', 'r === "navigate"', 'r === "nav"', 'r === "viewport"', 'r === "input"', 'r === "screenshot"', 'r === "snapshot"', 'r === "close"']) assert.ok(server.includes(r), r);
    assert.match(server, /try \{ await browserEngine\.close\(\); \} catch/);
    assert.match(server, /detectBrowseIntent\(body\.text\)/);
    assert.match(server, /capRoute\?\.capability !== "youtube"/);
    assert.match(server, /broadcast\("browser_opened"/);
  });
  test("docs + tour mention the built-in Browser", () => {
    assert.match(read("CHANGELOG.md").split("## v1.2.21")[0], /Built-in interactive Browser/);
    assert.match(read("README.md"), /Built-in interactive Browser/);
    assert.match(read("web", "quick_tour.js"), /built-in <b>Browser<\/b>/);
    assert.match(read("package.json"), /tests\/v1222_builtin_browser\.test\.mjs/);
  });
});

// ====================================================================================== real headless Chrome E2E
const BROWSER = findBrowser();
const TEST_PAGE = `<!doctype html><html><head><title>HMD Browser Test</title></head><body style="margin:0;font:16px sans-serif">
<h1 style="margin:0;height:60px">Hello from the built-in browser</h1>
<button id="btn" style="position:absolute;left:20px;top:100px;width:220px;height:60px" onclick="document.getElementById('count').textContent = String(Number(document.getElementById('count').textContent) + 1)">Click me</button>
<p style="position:absolute;left:20px;top:180px;margin:0">Count: <span id="count">0</span></p>
<input id="field" style="position:absolute;left:20px;top:230px;width:200px;height:30px" oninput="document.getElementById('echo').textContent = this.value">
<p style="position:absolute;left:20px;top:280px;margin:0">Echo: <span id="echo"></span></p>
<a style="position:absolute;left:20px;top:330px" href="https://example.com/docs">Example docs link</a>
<script>console.error("hmd-test-console-error"); console.log("plain log is not an error");</script>
</body></html>`;

describe("v1.2.22 real headless Chrome: engine + /api/browser/* + agent browsing + Browser tab UI", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let site; let sitePort; let base; let token; let page;
  const call = async (method, p, body) => {
    const res = await fetch(`${base}${p}`, { method, headers: { "x-hivemind-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    base = demo.url; token = demo.app.accessToken;
    site = http.createServer((req, res) => {
      if (req.url === "/redirect-to-hmd") { res.writeHead(302, { location: `http://127.0.0.1:${demo.app.port}/api/health` }); return res.end(); }
      if (req.url === "/fetch-hmd") { res.writeHead(200, { "content-type": "text/html" }); return res.end(`<!doctype html><title>Fetch probe</title><p id="r">pending</p><script>fetch("http://127.0.0.1:${demo.app.port}/api/health").then((r) => r.text()).then((t) => { document.getElementById("r").textContent = "LEAK " + t; }, () => { document.getElementById("r").textContent = "fetch blocked"; });</script>`); }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(TEST_PAGE);
    });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    sitePort = site.address().port;
    assert.notEqual(sitePort, demo.app.port);
  });
  after(async () => {
    try { await page?.close(); } catch { /* closed */ }
    try { await demo?.app.browserEngine.close(); } catch { /* closed */ }
    await new Promise((r) => site?.close(() => r()) ?? r());
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  test("idle until used: no Chrome, status reports running:false + browserFound; routes need the token", async () => {
    const st = await call("GET", "/api/browser/status");
    assert.equal(st.status, 200); assert.equal(st.data.running, false); assert.equal(st.data.browserFound, true); assert.equal(demo.app.browserEngine.pid, null);
    assert.equal((await fetch(`${base}/api/browser/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/browser/navigate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: "https://example.com" }) })).status, 401);
    assert.equal((await call("POST", "/api/browser/screenshot", {})).status, 409, "nothing to capture yet");
  });

  test("navigating to Hivemind's own port (any loopback spelling) or a non-web scheme is rejected with 400 — and launches nothing", async () => {
    for (const url of [`127.0.0.1:${demo.app.port}`, `http://localhost:${demo.app.port}/api/state`, `http://[::1]:${demo.app.port}/`, `http://0.0.0.0:${demo.app.port}`, "file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,hi", "chrome://settings"]) {
      const r = await call("POST", "/api/browser/navigate", { url });
      assert.equal(r.status, 400, url);
    }
    assert.equal(demo.app.browserEngine.pid, null, "Chrome still not started");
  });

  test("navigate -> status running with title + url; isolated profile created under <dataDir>/browser-profile", async () => {
    const r = await call("POST", "/api/browser/navigate", { url: `127.0.0.1:${sitePort}` });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.running, true); assert.equal(r.data.title, "HMD Browser Test"); assert.equal(r.data.url, `http://127.0.0.1:${sitePort}/`);
    assert.equal(r.data.loading, false); assert.equal(r.data.canGoBack, false);
    assert.ok(fs.existsSync(path.join(demo.dataDir, "browser-profile")), "profile folder exists");
    assert.equal(demo.app.browserEngine.profileDir, path.join(path.resolve(demo.dataDir), "browser-profile"));
    assert.ok(pidAlive(demo.app.browserEngine.pid));
    const st = await call("GET", "/api/browser/status");
    assert.equal(st.data.running, true); assert.equal(st.data.title, "HMD Browser Test");
  });

  test("snapshot: visible text, links and console errors", async () => {
    const r = await call("POST", "/api/browser/snapshot", {});
    assert.equal(r.status, 200);
    assert.equal(r.data.title, "HMD Browser Test"); assert.equal(r.data.url, `http://127.0.0.1:${sitePort}/`);
    assert.match(r.data.text, /Hello from the built-in browser/); assert.match(r.data.text, /Count: 0/);
    assert.ok(r.data.text.length <= SNAPSHOT_TEXT_MAX);
    assert.deepEqual(r.data.links, [{ text: "Example docs link", href: "https://example.com/docs" }]);
    assert.ok(r.data.consoleErrors.includes("hmd-test-console-error"), JSON.stringify(r.data.consoleErrors));
    assert.ok(!r.data.consoleErrors.some((e) => /plain log/.test(e)), "console.log is not an error");
  });

  test("screenshot: a real PNG data URL at the viewport size (+ optional save into attachments)", async () => {
    const r = await call("POST", "/api/browser/screenshot", {});
    assert.equal(r.status, 200);
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(r.data.dataUrl); assert.ok(m, "png data url");
    const png = Buffer.from(m[1], "base64");
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG signature");
    assert.equal(png.readUInt32BE(16), 1280); assert.equal(png.readUInt32BE(20), 800);
    assert.match(r.data.name, /^browser-127-0-0-1-.*\.png$/); assert.equal(r.data.title, "HMD Browser Test"); assert.equal(r.data.url, `http://127.0.0.1:${sitePort}/`);
    const s = await call("POST", "/api/browser/screenshot", { save: true });
    assert.match(s.data.attachmentUrl, /^\/api\/attachments\/brw_[\w]+\.png$/);
    const img = await fetch(`${base}${s.data.attachmentUrl}?token=${token}`);
    assert.equal(img.status, 200); assert.equal(img.headers.get("content-type"), "image/png");
  });

  test("input: clicking the button increments the DOM counter; typing reaches the focused field", async () => {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) assert.equal((await call("POST", "/api/browser/input", { kind: "mouse", type, x: 120, y: 130 })).status, 200);
    await waitFor(async () => /Count: 1/.test((await call("POST", "/api/browser/snapshot", {})).data.text), { what: "counter = 1" });
    await call("POST", "/api/browser/input", { kind: "mouse", type: "mousePressed", x: 100, y: 245 });
    await call("POST", "/api/browser/input", { kind: "mouse", type: "mouseReleased", x: 100, y: 245 });
    for (const ch of "hive") { await call("POST", "/api/browser/input", { kind: "key", type: "keyDown", key: ch, code: `Key${ch.toUpperCase()}`, text: ch }); await call("POST", "/api/browser/input", { kind: "key", type: "keyUp", key: ch, code: `Key${ch.toUpperCase()}` }); }
    await waitFor(async () => /Echo: hive/.test((await call("POST", "/api/browser/snapshot", {})).data.text), { what: "typed text echoed" });
    await call("POST", "/api/browser/input", { kind: "wheel", x: 100, y: 100, deltaY: 200 });
    assert.equal((await call("POST", "/api/browser/input", { kind: "mouse", type: "mouseWheel", x: 1, y: 1 })).status, 400);
    assert.equal((await call("POST", "/api/browser/input", { kind: "key", type: "char" })).status, 400);
  });

  test("viewport: clamped and applied to the live page", async () => {
    const r = await call("POST", "/api/browser/viewport", { width: 100, height: 5000 });
    assert.deepEqual(r.data.viewport, { width: 320, height: 1200 });
    const v = await call("POST", "/api/browser/viewport", { width: 1000, height: 700 });
    assert.deepEqual(v.data.viewport, { width: 1000, height: 700 });
    const s = await call("POST", "/api/browser/screenshot", {});
    const png = Buffer.from(s.data.dataUrl.split(",")[1], "base64");
    assert.equal(png.readUInt32BE(16), 1000); assert.equal(png.readUInt32BE(20), 700);
  });

  test("defence in depth: a redirect or fetch() from a page to Hivemind's port is blocked inside the browser", async () => {
    await call("POST", "/api/browser/navigate", { url: `http://127.0.0.1:${sitePort}/redirect-to-hmd` });
    const snap = (await call("POST", "/api/browser/snapshot", {})).data;
    assert.doesNotMatch(snap.text, /hivemind-desktop|"ok":true/, "the API answer never reached the page");
    await call("POST", "/api/browser/navigate", { url: `http://127.0.0.1:${sitePort}/fetch-hmd` });
    await waitFor(async () => /fetch blocked|LEAK/.test((await call("POST", "/api/browser/snapshot", {})).data.text), { what: "fetch settled" });
    const s2 = (await call("POST", "/api/browser/snapshot", {})).data;
    assert.match(s2.text, /fetch blocked/); assert.doesNotMatch(s2.text, /LEAK/);
    assert.ok(s2.consoleErrors.some((e) => /blocked a request to Hivemind Desktop's own API port/.test(e)), JSON.stringify(s2.consoleErrors));
  });

  test("nav: back / forward / reload / bad action", async () => {
    let r = await call("POST", "/api/browser/nav", { action: "back" });
    assert.equal(r.status, 200); assert.equal(r.data.canGoForward, true);
    r = await call("POST", "/api/browser/nav", { action: "forward" });
    assert.match(r.data.url, /\/fetch-hmd$/);
    assert.equal((await call("POST", "/api/browser/nav", { action: "reload" })).status, 200);
    assert.equal((await call("POST", "/api/browser/nav", { action: "self-destruct" })).status, 400);
    await call("POST", "/api/browser/navigate", { url: `http://127.0.0.1:${sitePort}/` });
  });

  test("SSE stream: state + JPEG frames while a viewer is connected; the screencast stops when it leaves", async () => {
    const ac = new AbortController();
    const res = await fetch(`${base}/api/browser/stream?token=${token}`, { signal: ac.signal });
    assert.equal(res.status, 200); assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ""; let frame = null; let sawState = false;
    const t0 = Date.now();
    while (!frame && Date.now() - t0 < 10000) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (\w+)/m.exec(chunk)?.[1]; const data = /^data: (.*)$/m.exec(chunk)?.[1];
        if (ev === "state") sawState = true;
        if (ev === "frame") frame = JSON.parse(data);
      }
      if (!frame && sawState) await call("POST", "/api/browser/input", { kind: "wheel", x: 50, y: 50, deltaY: 1 }); // nudge a repaint
    }
    assert.ok(sawState, "state event"); assert.ok(frame, "frame event");
    assert.ok(frame.w > 0 && frame.h > 0);
    assert.deepEqual([...Buffer.from(frame.data, "base64").subarray(0, 3)], [0xff, 0xd8, 0xff], "JPEG frame");
    assert.equal(demo.app.browserEngine.status().screencasting, true);
    ac.abort(); try { await reader.cancel(); } catch { /* aborted */ }
    await waitFor(() => demo.app.browserEngine.status().screencasting === false && demo.app.browserEngine.status().viewers === 0, { what: "screencast stopped with 0 viewers" });
  });

  test("agent browsing: 'open <url> in the browser' hands the active model a snapshot + screenshot", async () => {
    const tid = demo.app.store.addThread({ projectId: demo.projectId, title: "Browse chat" }).id;
    const seen = [];
    const orig = demo.app.orchestrator.handleMessage.bind(demo.app.orchestrator);
    demo.app.orchestrator.handleMessage = async (threadId, prompt, options) => { if (threadId === tid) seen.push(prompt); return orig(threadId, prompt, options); };
    try {
      const sse = []; const ac = new AbortController();
      const evRes = await fetch(`${base}/api/events?token=${token}`, { signal: ac.signal });
      const reader = evRes.body.getReader(); const dec = new TextDecoder();
      (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; sse.push(dec.decode(value)); } } catch { /* aborted */ } })();
      const r = await call("POST", `/api/threads/${tid}/message`, { text: `open http://127.0.0.1:${sitePort}/ in the browser and tell me what's on it` });
      assert.equal(r.status, 202, JSON.stringify(r.data));
      await waitFor(() => seen.length > 0, { what: "prompt reached the orchestrator" });
      const prompt = seen[0];
      assert.match(prompt, /## Live web page \(opened in Hivemind's built-in browser\)/);
      assert.match(prompt, /Title: HMD Browser Test/); assert.match(prompt, /Hello from the built-in browser/);
      assert.match(prompt, /Example docs link -> https:\/\/example\.com\/docs/); assert.match(prompt, /hmd-test-console-error/);
      const shotPath = /Screenshot of the visible viewport[^:]*: (.+\.png)/.exec(prompt)?.[1];
      assert.ok(shotPath && fs.existsSync(shotPath), "the screenshot file the model is pointed at exists");
      assert.deepEqual([...fs.readFileSync(shotPath).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      const user = demo.app.store.getMessages(tid).find((m) => m.role === "user");
      assert.equal(user.meta.browser.url, `http://127.0.0.1:${sitePort}/`); assert.equal(user.meta.browser.title, "HMD Browser Test");
      assert.ok(user.meta.attachments.some((a) => /^\/api\/attachments\/brw_\w+\.png$/.test(a.url)), "screenshot shows in the chat bubble");
      await waitFor(() => sse.join("").includes("event: browser_opened"), { what: "browser_opened SSE" });
      ac.abort();
      // a self-port URL is never opened for a model either: the model is told it failed instead
      seen.length = 0;
      await call("POST", `/api/threads/${tid}/message`, { text: `browse http://127.0.0.1:${demo.app.port}/api/state`, now: true });
      await waitFor(() => seen.length > 0, { what: "second prompt" });
      assert.match(seen[0], /failed: blocked: the built-in browser can never open Hivemind Desktop's own local API server/);
    } finally { demo.app.orchestrator.handleMessage = orig; }
  });

  test("close: Chrome terminates cleanly and status reports running:false", async () => {
    const pid = demo.app.browserEngine.pid; assert.ok(pid);
    const r = await call("POST", "/api/browser/close", {});
    assert.equal(r.status, 200); assert.equal(r.data.running, false); assert.equal(r.data.url, "");
    await waitFor(() => !pidAlive(pid), { what: "Chrome process gone" });
    assert.equal(demo.app.browserEngine.pid, null);
    assert.equal((await call("GET", "/api/browser/status")).data.running, false);
  });

  test("live UI: the Browser top-bar tab opens #view-browser (toolbar + idle chips + canvas), navigates and paints frames, zero page errors", async () => {
    page = await openCdpPage(`${base}/#token=${encodeURIComponent(token)}`, { width: 1440, height: 900 });
    assert.equal(await page.evaluate(`!!document.querySelector('#tabs .tab[data-tab="browser"] use[href="#i-globe"]')`), true);
    await page.evaluate(`document.querySelector('#tabs .tab[data-tab="browser"]').click(), true`);
    await page.waitFor(`(() => { const v = document.querySelector("#view-browser"); if (!v) return false; const r = v.getBoundingClientRect(); return r.width > 200 && r.height > 200 && v.closest("#dock") !== null; })()`);
    const ui = await page.evaluate(`(() => { const v = document.querySelector("#view-browser"); return {
      tabOn: document.querySelector('#tabs .tab[data-tab="browser"]').classList.contains("on"),
      bar: !!v.querySelector(".br-bar"), btns: [...v.querySelectorAll(".br-bar [data-br]")].map((b) => b.dataset.br),
      moreBtns: [...v.querySelectorAll(".br-more-pop [data-br]")].map((b) => b.dataset.br),
      backDisabled: v.querySelector('[data-br="back"]').disabled, captureDisabled: v.querySelector('[data-br="capture"]').disabled,
      placeholder: v.querySelector(".br-url").placeholder, idle: !v.querySelector(".br-idle").hidden,
      chips: [...v.querySelectorAll(".br-chip")].map((c) => c.textContent), canvas: !!v.querySelector("canvas.br-canvas[tabindex='0']"),
      note: v.querySelector(".br-note").textContent }; })()`);
    assert.equal(ui.tabOn, true); assert.equal(ui.bar, true);
    assert.deepEqual(ui.btns, ["back", "forward", "reload", "annotate", "vault-fill", "profile", "more", "stop"]);
    for (const k of ["capture", "bookmark", "private", "history", "downloads", "settings", "external"]) assert.ok(ui.moreBtns.includes(k), `overflow menu has ${k}`);
    assert.equal(ui.backDisabled, true); assert.equal(ui.captureDisabled, true);
    assert.equal(ui.placeholder, "Search Google or type a URL...");
    assert.equal(ui.idle, true); assert.deepEqual(ui.chips, ["localhost:3000", "localhost:5173", "localhost:8080", "localhost:1420"]); assert.equal(ui.canvas, true);
    assert.match(ui.note, /isolated profile/);
    // the stream is open only while the panel shows
    await waitFor(() => demo.app.browserEngine.status().viewers === 1, { what: "UI stream connected" });
    // type a URL into the address bar and Go
    await page.evaluate(`(() => { const i = document.querySelector("#view-browser .br-url"); i.value = "127.0.0.1:${sitePort}"; i.form.requestSubmit(); return true; })()`);
    await page.waitFor(`document.querySelector("#view-browser").dataset.running === "1" && !document.querySelector("#view-browser .br-canvas").hidden`, 30000);
    await page.waitFor(`(() => { const c = document.querySelector("#view-browser .br-canvas"); return c.width > 300 && c.height > 200; })()`, 15000);
    const after = await page.evaluate(`(() => { const v = document.querySelector("#view-browser"); return { idle: v.querySelector(".br-idle").hidden, url: v.querySelector(".br-url").value, capture: v.querySelector('[data-br="capture"]').disabled, stop: v.querySelector('[data-br="stop"]').disabled }; })()`);
    assert.equal(after.idle, true); assert.equal(after.url, `http://127.0.0.1:${sitePort}/`); assert.equal(after.capture, false); assert.equal(after.stop, false);
    // the viewport followed the stage size (debounced ResizeObserver)
    await waitFor(() => demo.app.browserEngine.status().viewport.width !== 1000, { what: "viewport synced to the stage" });
    // 📷 To Chat (inside ••• menu) attaches a screenshot chip to the composer
    await page.evaluate(`document.querySelector('#view-browser [data-br="more"]').click(); document.querySelector('#view-browser [data-br="capture"]').click(); true`);
    await page.waitFor(`[...document.querySelectorAll("#attachments .chip, .attachments .chip, .chip")].some((c) => /browser-127-0-0-1/.test(c.textContent))`, 15000);
    // hiding the panel closes the stream
    await page.evaluate(`document.querySelector('#tabs .tab[data-tab="chat"]').click(), true`);
    await waitFor(() => demo.app.browserEngine.status().viewers === 0, { what: "stream closed while hidden" });
    assert.deepEqual(page.errors, []);
    await call("POST", "/api/browser/close", {});
  });
});
