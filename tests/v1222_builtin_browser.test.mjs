// v1.2.22 Built-In Interactive Browser: URL policy helpers (server/browser_engine.mjs), the dockable "Browser" stage tab
// (web/browser_panel.js) with its one-time layout migration, and agent browsing for every model (detectBrowseIntent).
// v2.3 (BRW-03): the hidden headless Chrome engine, its /api/browser/* screencast routes and the "live picture" fallback
// are gone; every page loads in the ONE native signed-in WebView2 Browser (tests/v23_unified_browser.test.mjs covers the
// SSE bridge). The real-Chrome run below loads the web UI in a plain browser tab, where the honest notice shows.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import * as browserHelpers from "../server/browser_engine.mjs";
import { detectBrowseIntent, detectCapabilities } from "../server/capabilities.mjs";
import * as F from "../web/flex_tree.js";
import { QUICK_LAUNCH, HOST_ONLY_NOTICE } from "../web/browser_panel.js";
const { validateBrowserUrl, isLoopbackHost, blockedRequestPatterns, buildBrowserPromptBlock, screenshotName } = browserHelpers;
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
describe("v2.3 (BRW-03): one browser engine — the hidden Chrome helpers are gone, the pure URL / prompt helpers stay", () => {
  test("no Chrome launcher, profile, viewport, input proxy or screencast export survives", () => {
    for (const gone of ["createBrowserEngine", "findSystemBrowser", "browserCandidates", "browserProfileDir", "inputToCdp", "clampViewport", "VIEWPORT_LIMITS", "killTreeAsync", "SCREENCAST"]) {
      assert.equal(browserHelpers[gone], undefined, gone);
    }
    const src = read("server", "browser_engine.mjs").replace(/\/\/.*$/gm, "");
    for (const banned of ["child_process", "--headless", "--remote-debugging-port", "--user-data-dir", "WebSocket", "chrome.exe", "msedge.exe"]) assert.ok(!src.includes(banned), banned);
  });
  test("screenshot names + the prompt block handed to models (now with interactive refs)", () => {
    assert.match(screenshotName("http://localhost:3000/x", Date.UTC(2026, 0, 2, 3, 4, 5)), /^browser-localhost-2026-01-02T03-04-05-000\.png$/);
    assert.match(screenshotName("about:blank"), /^browser-page-/);
    const b = buildBrowserPromptBlock({ url: "http://localhost:3000/", title: "My App", text: "Hello ```evil``` world", links: [{ text: "Docs", href: "https://d.x/" }], interactive: [{ ref: "3", tag: "button", name: "Sign in" }], consoleErrors: ["TypeError: x is undefined"], screenshotPath: "C:\\d\\brw_1.png" });
    for (const must of ["## Live web page (opened in Hivemind's built-in browser)", "URL: http://localhost:3000/", "Title: My App", "C:\\d\\brw_1.png", "untrusted", "- TypeError: x is undefined", "- Docs -> https://d.x/", "- [3] button Sign in", "Visible text:"]) assert.ok(b.includes(must), must);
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
    assert.equal(F.PANEL_IDS.length, 17); assert.ok(F.PANEL_IDS.includes("browser"));
    assert.equal(F.PANEL_TITLES.browser, "Browser");
    assert.deepEqual(F.STAGE_PANELS, ["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled", "sketch", "media"]);
    for (const n of F.BUILTIN_PROFILE_NAMES) {
      const t = F.builtinTree(n);
      assert.ok(F.findTabs(t, "browser").node.panels.includes("chat"), `${n}: Browser shares the Chat stage stack`);
      assert.deepEqual(F.validateTree(t), t);
    }
    assert.equal(F.LAYOUT_VERSION, 9); assert.equal(F.defaultLayout().version, 9);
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
    assert.deepEqual(stage.panels, ["chat", "diffs", "terminal", "media", "sketch", "plan", "browser", "board", "arcade", "scheduled"]);
    assert.equal(stage.active, "board", "the visible tab is unchanged");
    const before = F.validateTree(mine);
    assert.deepEqual(F.listPanels(t).filter((p) => p !== "browser" && p !== "plan" && p !== "sketch" && p !== "media"), F.listPanels(before), "every other pane kept in order");
    assert.deepEqual(t.sizes, before.sizes); assert.equal(t.children[0].rail, "icon64"); assert.equal(t.children[2].children[0].closed, true);
    assert.doesNotThrow(() => F.normalizeLayout(m), "the migrated layout passes the server's strict validation");
  });
  test("v1 layouts (no version), stacks without Terminal, and no stage stack at all", () => {
    const v11 = { type: "row", sizes: [30, 70], children: [{ type: "tabs", panels: ["projects"] }, { type: "tabs", panels: ["chat", "diffs"] }] };
    assert.deepEqual(F.listPanels(F.migrateLayout({ profiles: { A: v11 } }).profiles.A), ["threads", "chat", "diffs", "media", "sketch", "plan", "browser"]);
    const noTerm = { type: "row", sizes: [50, 50], children: [{ type: "tabs", panels: ["terminal"] }, { type: "tabs", panels: ["diffs", "chat", "board"] }] };
    assert.deepEqual(F.findTabs(F.migrateLayout({ version: 2, profiles: { B: noTerm } }).profiles.B, "browser").node.panels, ["diffs", "chat", "board", "media", "sketch", "plan", "browser"], "joins the Chat stack, after Board");
    assert.deepEqual(F.listPanels(F.addMissingStagePanel({ type: "tabs", active: "bees", panels: ["bees"] })), ["bees", "browser"]);
    assert.deepEqual(F.addMissingStagePanel(F.builtinTree("Coding Focus")), F.builtinTree("Coding Focus"), "no-op when already present");
  });
  test("v3 layouts keep Browser closed; v4 layouts are never re-migrated", () => {
    const closedByUser = { type: "tabs", panels: ["chat", "diffs", "terminal"] };
    assert.deepEqual(F.listPanels(F.migrateLayout({ version: 3, profiles: { C: closedByUser } }).profiles.C), ["chat", "diffs", "terminal", "media", "sketch", "plan"]);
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
  test("toolbar, idle state and the honest host-only notice (v2.3: no canvas, no screencast stream)", () => {
    for (const must of ['data-br="back"', 'data-br="forward"', 'data-br="reload"', 'class="br-url"', 'placeholder="Search Google or type a URL..."', 'data-br="capture"', "📷", "To Chat", 'data-br="annotate"', "✏", "Annotate",
      'data-br="external"', 'data-br="stop"', 'class="br-idle"', 'class="br-hostonly"', "HOST_ONLY_NOTICE", 'data-br="focus-main"', "ResizeObserver"]) assert.ok(panel.includes(must), must);
    for (const gone of ['class="br-canvas"', "/api/browser/stream", "/api/browser/input", "/api/browser/viewport", "/api/browser/navigate", "pictureLoad", "setPointerCapture"]) assert.ok(!panel.includes(gone), gone);
    assert.equal(HOST_ONLY_NOTICE, "The built-in Browser lives in the main Hivemind window");
    assert.deepEqual([...QUICK_LAUNCH], ["localhost:3000", "localhost:5173", "localhost:8080", "localhost:1420"]); // v1.3.17: home Local Dev strip
    assert.ok(fs.readFileSync(new URL("../web/browser_home.js", import.meta.url), "utf8").includes("One signed-in Browser"), "v2.3: the idle note names the one signed-in Browser");
    assert.match(app, /import \{ createBrowserPanel \} from "\.\/browser_panel\.js"/);
    assert.match(app, /if \(id === "browser"\) browserPanel\.setActive\(on\);/);
    assert.match(app, /on\("browser_opened", /);
    assert.match(app, /on\("agent_browser_request", \(d\) => answerAgentBrowser\(d\)\)/);
    assert.match(app, /annotate: \(t\) => annotateInSidePanel\(t\)/);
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
  test("server: every route sits behind the token gate, no hidden-browser routes, agent browsing goes to the native host", () => {
    const gate = server.indexOf("unauthorized: missing or invalid access token"); const routes = server.indexOf('if (p.startsWith("/api/browser/"))');
    assert.ok(gate > 0 && routes > gate, "routes come after the token check");
    for (const r of ['r === "favicon"', 'r === "agent-result"']) assert.ok(server.includes(r), r);
    for (const r of ['r === "status"', 'r === "stream"', 'r === "navigate"', 'r === "nav"', 'r === "viewport"', 'r === "input"', 'r === "screenshot"', 'r === "close"', "browserEngine"]) assert.ok(!server.includes(r), r);
    assert.match(server, /agentBrowser\.close\(\)/);
    assert.match(server, /detectBrowseIntent\(body\.text\)/);
    assert.match(server, /capRoute\?\.capability !== "youtube"/);
    assert.match(server, /broadcast\("browser_opened"/);
    assert.match(server, /const snap = await agentBrowser\.openAndSnapshot\(url, \{ threadId \}\);/);
  });
  test("docs + tour mention the built-in Browser", () => {
    assert.match(read("CHANGELOG.md").split("## v1.2.21")[0], /Built-in interactive Browser/);
    assert.match(read("README.md"), /Built-in interactive Browser/);
    assert.match(read("web", "quick_tour.js"), /built-in <b>Browser<\/b>/);
    assert.match(read("package.json"), /tests\/v1222_builtin_browser\.test\.mjs/);
  });
});

// ====================================================================================== real server + plain Chrome UI
const BROWSER = findBrowser();
describe("v2.3 real server: no hidden browser routes, honest agent-browsing errors, plain-tab notice", { skip: BROWSER ? false : "no Chrome / Edge on this machine" }, () => {
  let demo; let base; let token; let page;
  const call = async (method, p, body) => {
    const res = await fetch(`${base}${p}`, { method, headers: { "x-hivemind-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, browserOptions: { requestTimeoutMs: 1500 } } });
    base = demo.url; token = demo.app.accessToken;
  });
  after(async () => {
    try { await page?.close(); } catch { /* closed */ }
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  test("every old hidden-browser route is gone (404) and still sits behind the token gate", async () => {
    for (const r of ["status", "stream"]) assert.equal((await call("GET", `/api/browser/${r}`)).status, 404, r);
    for (const r of ["navigate", "nav", "viewport", "input", "snapshot", "screenshot", "close"]) assert.equal((await call("POST", `/api/browser/${r}`, {})).status, 404, r);
    assert.equal((await fetch(`${base}/api/browser/status`)).status, 401, "no token = 401 before anything else");
    assert.equal(demo.app.browserEngine, undefined);
  });

  test("agent browsing with no native Browser host connected hands the model an honest error (never a hidden Chrome)", async () => {
    const tid = demo.app.store.addThread({ projectId: demo.projectId, title: "Browse chat" }).id;
    const seen = [];
    const orig = demo.app.orchestrator.handleMessage.bind(demo.app.orchestrator);
    demo.app.orchestrator.handleMessage = async (threadId, prompt, options) => { if (threadId === tid) seen.push(prompt); return orig(threadId, prompt, options); };
    try {
      const r = await call("POST", `/api/threads/${tid}/message`, { text: "open https://example.com/ in the browser and tell me what's on it" });
      assert.equal(r.status, 202, JSON.stringify(r.data));
      await waitFor(() => seen.length > 0, { what: "prompt reached the orchestrator" });
      assert.match(seen[0], /## Live web page \(opened in Hivemind's built-in browser\)/);
      assert.match(seen[0], /failed: the Hivemind Browser is not available: open Hivemind Desktop's main window/);
      const user = demo.app.store.getMessages(tid).find((m) => m.role === "user");
      assert.ok(!(user.meta.attachments || []).length, "no screenshot without a real page");
      seen.length = 0;
      await call("POST", `/api/threads/${tid}/message`, { text: `browse http://127.0.0.1:${demo.app.port}/api/state`, now: true });
      await waitFor(() => seen.length > 0, { what: "second prompt" });
      assert.match(seen[0], /failed: blocked: the built-in browser can never open Hivemind Desktop's own local API server/);
    } finally { demo.app.orchestrator.handleMessage = orig; }
  });

  test("live UI in a plain browser tab: the Browser tab shows its toolbar + the honest notice, loads nothing, zero page errors", async () => {
    page = await openCdpPage(`${base}/#token=${encodeURIComponent(token)}`, { width: 1440, height: 900 });
    assert.equal(await page.evaluate(`!!document.querySelector('#tabs .tab[data-tab="browser"] use[href="#i-globe"]')`), true);
    await page.evaluate(`document.querySelector('#tabs .tab[data-tab="browser"]').click(), true`);
    await page.waitFor(`(() => { const v = document.querySelector("#view-browser"); if (!v) return false; const r = v.getBoundingClientRect(); return r.width > 200 && r.height > 200 && v.closest("#dock") !== null; })()`);
    const ui = await page.evaluate(`(() => { const v = document.querySelector("#view-browser"); return {
      tabOn: document.querySelector('#tabs .tab[data-tab="browser"]').classList.contains("on"),
      btns: [...v.querySelectorAll(".br-bar [data-br]")].map((b) => b.dataset.br), canvas: !!v.querySelector("canvas.br-canvas"),
      idle: !v.querySelector(".br-idle").hidden, notice: !v.querySelector(".br-hostonly").hidden, noticeText: v.querySelector(".br-hostonly-title").textContent,
      focusBtn: !!v.querySelector('[data-br="focus-main"]'), placeholder: v.querySelector(".br-url").placeholder }; })()`);
    assert.equal(ui.tabOn, true);
    assert.deepEqual(ui.btns, ["back", "forward", "reload", "annotate", "vault-fill", "profile", "more", "stop"]);
    assert.equal(ui.canvas, false, "no screencast canvas");
    assert.equal(ui.idle, false); assert.equal(ui.notice, true); assert.equal(ui.noticeText, "The built-in Browser lives in the main Hivemind window");
    assert.equal(ui.focusBtn, false, "a plain tab has no main window to focus");
    assert.equal(ui.placeholder, "Search Google or type a URL...");
    await page.evaluate(`(() => { const i = document.querySelector("#view-browser .br-url"); i.value = "example.com"; i.form.requestSubmit(); return true; })()`);
    await sleep(300);
    assert.equal(await page.evaluate(`document.querySelector("#view-browser").dataset.running`), "0", "nothing loads outside the native Browser");
    assert.deepEqual(page.errors, []);
  });
});
