// v1.2.10 Chat Turn Scrubber visual proof + shared 100 % SYNTHETIC fixture (also used by tests/v1210_divider_cursor.test.mjs).
// Seeds a few synthetic chats into the demo server, opens the 40-turn one in headless Chrome / Edge at 1440 x 900,
// hovers one dot of the history rail and saves a full-window screenshot (rail + hover preview card in the left margin).
// Usage: node scripts/v1210_scrubber_proof.mjs <out.png>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { findBrowser, stopBrowser, rmDirRetry } from "./boot_probe.mjs";
import { startDemo } from "./demo_server.mjs";

const TOPICS = ["the login form", "the billing export", "the cache layer", "the settings page", "the upload queue", "the search index", "the session store", "the audit log", "the rate limiter", "the email digest"];
const ACTIONS = ["Add input validation to", "Write tests for", "Profile and speed up", "Refactor", "Document", "Fix the flaky retry in", "Add dark mode to", "Review the error handling in"];
const syntheticPrompt = (i) => `${ACTIONS[i % ACTIONS.length]} ${TOPICS[(i * 3) % TOPICS.length]} (step ${i + 1})`;
const syntheticReply = (i) => `**Done.** Updated ${TOPICS[(i * 3) % TOPICS.length]} in \`src/module_${i + 1}.ts\` and added ${2 + (i % 5)} focused tests; all pass.\n\n\`\`\`ts\nexport const step${i + 1} = true;\n\`\`\`\n\n- Kept the public API unchanged\n- Next: wire the change into the nightly sweep and re-check the dashboards for regressions.`;

/** Seeds synthetic scrubber chats; returns { many, huge, single } thread ids + the expected texts. */
export function seedScrubberChats(store, projectId) {
  const base = Date.UTC(2026, 11, 1, 14, 0, 0);
  const mk = (title, n, key) => store.importThread({ projectId, title, importedFrom: "codex", importedKey: `demo:scrubber:${key}`, messages: Array.from({ length: n }, (_, i) => [
    { role: "user", text: syntheticPrompt(i), at: base + i * 4 * 60_000 },
    { role: "assistant", text: syntheticReply(i), at: base + i * 4 * 60_000 + 90_000 },
  ]).flat() }).thread.id;
  return { many: mk("Scrubber demo: 40 turns", 40, "many"), huge: mk("Scrubber demo: 500 turns", 500, "huge"), single: mk("Scrubber demo: 1 turn", 1, "single"), prompt: syntheticPrompt, base };
}

/** Minimal DevTools-protocol page driver (zero dependencies). */
export async function openCdpPage(url, { width = 1440, height = 900, browserPath = findBrowser() } = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-ts-"));
  const browser = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--mute-audio", `--window-size=${width},${height}`, "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ""; const t = setTimeout(() => reject(new Error("browser did not start")), 20000);
    browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
    browser.on("exit", (code) => { clearTimeout(t); reject(new Error(`browser exited (${code})`)); });
  });
  const ws = new WebSocket(wsUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); let sessionId = null; const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result); return; }
    if (msg.sessionId === sessionId && msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
  };
  const send = (method, params = {}, sid) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  const S = (m, p) => send(m, p, sessionId);
  await S("Runtime.enable"); await S("Page.enable");
  const viewport = (w, h) => S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await viewport(width, height);
  const evaluate = async (expression) => { const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; };
  const waitFor = async (expr, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expr)) return true; await sleep(80); } throw new Error(`timeout waiting for: ${expr}`); };
  const ready = async () => { await waitFor("document.readyState === 'complete' && !!window.__hmd"); await waitFor("document.querySelectorAll('#dock .dock-pane').length > 0"); await sleep(600); };
  await S("Page.navigate", { url }); await ready();
  /** open a thread by id (persisted pick + reload, exactly like a restart on that thread) */
  const openThread = async (tid) => { await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(tid)}); location.reload(); true`); await sleep(300); await ready(); await waitFor(`document.querySelectorAll("#chatList [data-mi]").length > 0`); await sleep(300); };
  const mouse = async (type, x, y, { buttons = 1, modifiers = 0 } = {}) => S("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1, modifiers });
  const hoverAt = (x, y) => mouse("mouseMoved", x, y, { buttons: 0 });
  const click = async (x, y) => { await hoverAt(x, y); await mouse("mousePressed", x, y); await mouse("mouseReleased", x, y, { buttons: 0 }); };
  const screenshot = async (file) => { const { data } = await S("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.from(data, "base64")); return file; };
  const close = async () => { try { ws.close(); } catch { /* closed */ } await stopBrowser(browser); return rmDirRetry(profile); };
  return { S, evaluate, waitFor, openThread, mouse, hoverAt, click, viewport, screenshot, close, errors };
}

/** Give Chat the full width of the stage: dock every other stage panel to an edge tab (the left sidebar stays). */
export const WIDE_CHAT_JS = `(() => { for (const id of window.__hmd.dock.visiblePanels()) if (!["chat", "projects", "threads"].includes(id)) window.__hmd.dock.dockPanel(id); return window.__hmd.dock.visiblePanels(); })()`;

/** Center of the i-th scrubber mark (or of the ^ cap with i = "cap"). */
export const markCenterJs = (i) => `(() => { const el = ${i === "cap" ? `document.querySelector(".turn-scrubber [data-ts-cap]")` : `document.querySelector('.turn-scrubber [data-ts="${Number(i)}"]')`}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const out = process.argv[2]; if (!out) { console.error("usage: node scripts/v1210_scrubber_proof.mjs <out.png>"); process.exit(2); }
  const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
  const ids = seedScrubberChats(demo.app.store, demo.projectId);
  const page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`);
  try {
    await page.openThread(ids.many);
    await page.evaluate(WIDE_CHAT_JS);
    await page.evaluate(`(() => { document.querySelectorAll(".dock-undo").forEach((c) => { c.hidden = true; }); return true; })()`); // hide the "Docked ... Undo" chip
    await new Promise((r) => setTimeout(r, 600));
    await page.waitFor(`window.__hmd.turnScrubber().visible`);
    // scroll up a little so the active turn sits in the middle of the rail, then hover a dot a few turns above it
    await page.evaluate(`(() => { const s = document.getElementById("chatScroll"); s.scrollTop = s.scrollHeight * 0.55; return true; })()`);
    await new Promise((r) => setTimeout(r, 400));
    const st = await page.evaluate(`window.__hmd.turnScrubber()`);
    const on = st.marks.findIndex((m) => st.active >= m.from && st.active <= m.to);
    const target = Math.max(0, on - 3);
    const c = await page.evaluate(markCenterJs(target));
    await page.hoverAt(c.x + 30, c.y); await page.hoverAt(c.x, c.y);
    await page.waitFor(`!document.querySelector(".turn-scrubber .ts-card").hidden`);
    await new Promise((r) => setTimeout(r, 250));
    await page.screenshot(out);
    const card = await page.evaluate(`(() => { const c = document.querySelector(".ts-card"); return { title: c.querySelector(".ts-title").textContent, count: c.querySelector(".ts-count").textContent, time: c.querySelector(".ts-time").textContent }; })()`);
    console.log(`proof saved: ${out}\n  marks=${st.marks.length} turns=${st.turns} active=${st.active + 1} hover card: "${card.title}" · ${card.count} · ${card.time}\n  page errors: ${page.errors.length}`);
  } finally { await page.close(); await demo.close(); await rmDirRetry(demo.dataDir); }
}
