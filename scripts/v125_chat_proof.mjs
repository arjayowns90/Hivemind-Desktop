// v1.2.5 visual proof (1440x900, 100 % SYNTHETIC data): Antigravity-style centered chat (right-aligned user bubble with
// square image tiles perched above, borderless left reply with "Worked for 2m ›", bullets / inline code / file links,
// muted footer, centered composer), "Queen Bee" (never a raw id) in BEES, zero horizontal scrollbars. Before the shot
// it also verifies in the live DOM: the native context menu is always prevented, a pane body / divider line open the
// dark menus, and System Metrics OFF / ON removes / restores the Metrics panel.
// Boots the demo server in a throwaway folder and drives headless Chrome / Edge over the DevTools protocol (zero deps).
// The DOM is privacy-scanned before the screenshot (user / git identity, home + repo paths). Any failure -> exit 1.
// Usage: node scripts/v125_chat_proof.mjs <output.png> [browser-executable]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn, execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDemo } from "./demo_server.mjs";
import { builtinTree } from "../web/flex_tree.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const VW = 1440; const VH = 900;
const outFile = path.resolve(argv[0] || path.join(ROOT, "docs", "screenshots", "v125_chat_ux_proof.png"));
const browserPath = [
  argv[1], process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  "/usr/bin/google-chrome", "/usr/bin/chromium",
].filter(Boolean).find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (!browserPath) { console.error("No Chrome / Edge found (pass the executable path as the 2nd argument)."); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = []; const notes = [];
const check = (ok, what) => { if (ok) notes.push(`ok   ${what}`); else errors.push(`check failed: ${what}`); };
let demo = null; let browser = null; let ws = null; let profile = null;

// ---- privacy guard (same rules as v12_docs_screenshots)
const GENERIC = new Set(["user", "users", "admin", "administrator", "root", "runner", "test", "dev", "node", "build", "owner", "default", "guest", "public", "home", "desktop", "app", "hivemind", "your", "name", "demo"]);
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PRIVACY = (() => {
  const terms = new Set(); const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !GENERIC.has(t) && !/\s/.test(t)) terms.add(t); };
  try { add(os.userInfo().username); } catch { /* none */ }
  add(path.basename(os.homedir()));
  const git = (k) => { try { return execFileSync("git", ["config", "--get", k], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true }).trim(); } catch { return ""; } };
  const name = git("user.name"); add(name); name.split(/[\s._-]+/).forEach(add); add(git("user.email").split("@")[0]);
  const rules = [
    { why: "user-profile path", re: /[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|Default\b|<|%|\$)[A-Za-z0-9]/i },
    { why: "path on a private (non-system) drive", re: /\b[D-Z]:[\\/]+[A-Za-z0-9]/ },
  ];
  for (const t of terms) rules.push({ why: "identity term", re: t.length >= 5 ? new RegExp(reEsc(t), "i") : new RegExp(`\\b${reEsc(t)}\\b`, "i") });
  for (const p of [os.homedir(), ROOT]) for (const v of [p, p.replace(/\\/g, "/")]) if (v.length >= 4) rules.push({ why: "home / repo path", re: new RegExp(reEsc(v), "i") });
  return rules;
})();
const leaks = (text) => PRIVACY.filter((r) => r.re.test(text)).map((r) => r.why);

// ---- tiny synthetic PNG encoder (gradient "photo" tiles; no assets needed)
function crc32(buf) { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; }
function png(w, h, px) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y); raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3); } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function killBrowser() { if (browser?.pid && browser.exitCode == null) { try { if (isWin) execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 8000 }); else browser.kill("SIGKILL"); } catch { /* gone */ } } }
process.on("exit", killBrowser);
const hard = setTimeout(() => { console.error("hard timeout"); killBrowser(); process.exit(1); }, 150_000);

try {
  const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
  demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: ["acme-web-app", "billing-service", "design-system"] }, serverOptions: { requireAuth: true } });
  const token = demo.app.accessToken; const { store } = demo.app;
  check(leaks(demo.dataDir).length === 0, "throwaway data folder path has no personal identifier");

  // synthetic attachments + conversation
  const attDir = path.join(demo.dataDir, "attachments"); fs.mkdirSync(attDir, { recursive: true });
  fs.writeFileSync(path.join(attDir, "tile-a.png"), png(96, 96, (x, y) => [20 + x, 24 + y / 2, 40 + (x + y) / 3]));
  fs.writeFileSync(path.join(attDir, "tile-b.png"), png(96, 96, (x, y) => [150 + x / 2, 96 + y / 2, 70 + y / 3]));
  const th = store.addThread({ projectId: demo.projectId, title: "Login page polish" });
  store.addMessage(th.id, { role: "user", text: "Make the login card match these two mockups: tighter spacing, the softer button, and keep the error banner above the form.", meta: { attachments: [{ name: "mockup-a.png", url: "/api/attachments/tile-a.png" }, { name: "mockup-b.png", url: "/api/attachments/tile-b.png" }] } });
  store.addMessage(th.id, {
    role: "queen", meta: { providerId: "fable", durationMs: 125_000, steps: [
      { kind: "read", name: "Read", summary: "src/pages/Login.tsx", status: "done" }, { kind: "edit", name: "Edit", summary: "src/pages/Login.tsx", status: "done" },
      { kind: "edit", name: "Edit", summary: "src/styles/login.css", status: "done" }, { kind: "command", name: "Bash", summary: "npm test -- login", status: "done" }] },
    text: [
      "- **Layout matched to the mockups:**",
      "  - Card padding is now `24px` with a `16px` gap between fields, and the `ErrorBanner` sits above the form.",
      "  - The primary button uses the softer `--accent-soft` fill with a `10px` radius.",
      "- **Files changed:**",
      "  - src/pages/Login.tsx — banner moved, field order unchanged.",
      "  - src/styles/login.css — spacing and button tokens.",
      "- **Preview:** shots/login_after.png sits next to the original for comparison.",
      "- **Want any tweaks?** Tell me if the card should be narrower on phones.",
    ].join("\n"),
  });
  store.state.messages[th.id].at(-1).at = Date.now() - 7 * 86_400_000; // "7d ago" footer
  store.state.messages[th.id].at(-2).at = Date.now() - 7 * 86_400_000 - 130_000;
  store.updateThread(th.id, { updatedAt: Date.now() });
  // a Queen record whose internal id looks random: the BEES card must still read "Queen Bee"
  store.upsertWorker({ id: "queen_mxiv3iyf_uvyu", name: "queen_mxiv3iyf_uvyu", role: "queen", providerId: "fable", effort: "high", task: "Review the login polish diff", status: "working", startedAt: Date.now() - 20_000, readOnly: true });

  // Minimalist Gen 1 with a wider center stage, so the 820 px reading column shows its side air gaps at 1440 px
  const tree = builtinTree("Minimalist Gen 1"); tree.sizes = [13, 61, 26];
  const layout = store.state.settings.layout;
  store.updateSettings({ layout: { ...layout, active: "Minimalist Gen 1", profiles: { ...(layout?.profiles || {}), "Minimalist Gen 1": tree } } });

  profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-chrome-"));
  browser = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--hide-scrollbars", "--mute-audio", `--window-size=${VW},${VH}`, "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ""; const t = setTimeout(() => reject(new Error("browser did not start")), 15000);
    browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
    browser.on("exit", (code) => reject(new Error(`browser exited (${code})`)));
  });
  ws = new WebSocket(wsUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); let sessionId = null;
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result); return; }
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.exceptionThrown") errors.push(`uncaught: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
  };
  const send = (method, params = {}, sid) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  const S = (m, p) => send(m, p, sessionId);
  await S("Runtime.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => { const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; };
  const waitFor = async (expr, ms = 12000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expr)) return; await sleep(80); } throw new Error(`timeout: ${expr}`); };

  await S("Page.navigate", { url: `${demo.url}/` }); await sleep(300);
  await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(th.id)}); true`);
  await S("Page.navigate", { url: `${demo.url}/#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!window.__hmd && !!document.querySelector('#dock .dock-pane') && !!document.querySelector('#chatList .msg.user')", 15000);
  await sleep(1000);

  // ---- System Metrics OFF -> panel gone; ON -> back; OFF again for the shot (the demo default)
  const hasMetrics = () => evaluate("window.__hmd.dock.hasPanel('metrics')");
  const metricsOn = () => evaluate("document.querySelector('#btnMetrics').classList.contains('on')");
  if (!(await metricsOn())) { await evaluate("document.querySelector('#btnMetrics').click(); true"); await waitFor("document.querySelector('#btnMetrics').classList.contains('on')"); }
  check(await hasMetrics(), "metrics ON: Metrics panel in the layout, gauge button active");
  await evaluate("document.querySelector('#btnMetrics').click(); true");
  await waitFor("!window.__hmd.dock.hasPanel('metrics')");
  check(!(await metricsOn()) && !(await evaluate("!!document.querySelector('.dock-pane[data-active=metrics]')")), "metrics OFF: panel removed completely, button inactive");
  await evaluate("document.querySelector('#btnMetrics').click(); true");
  await waitFor("window.__hmd.dock.hasPanel('metrics') && document.querySelector('#btnMetrics').classList.contains('on')");
  check(await evaluate("!!document.querySelector('.dock-pane[data-active=metrics]') && !document.querySelector('#metricsWidget').hidden"), "metrics ON again: panel restored, live widget shown");
  await evaluate("document.querySelector('#btnMetrics').click(); true");
  await waitFor("!window.__hmd.dock.hasPanel('metrics')");

  // ---- context menus: native menu always prevented; pane body / divider / top bar / text field menus
  const rclick = (sel) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect();
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: r.left + Math.min(20, r.width / 2), clientY: r.top + Math.min(20, r.height / 2), button: 2 });
    el.dispatchEvent(e); const m = document.querySelector(".ctx-menu"); const labels = m ? [...m.querySelectorAll(".ctx-label")].map((x) => x.textContent) : [];
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return { prevented: e.defaultPrevented, labels }; })()`);
  const body = await rclick(".dock-pane[data-active=charts] .dock-body") || await rclick(".dock-pane[data-active=models] .dock-body");
  check(body?.prevented && body.labels.includes("Pop out window ↗") && body.labels.includes("Reset Layout"), `pane body -> full panel menu (${body?.labels.slice(0, 3).join(", ")}…)`);
  const div = await rclick("#dock .dock-splitter");
  check(div?.prevented && div.labels.some((l) => /^Expand /.test(l)) && div.labels.includes("Split Evenly (50 / 50)") && div.labels.includes("Swap Neighbours"), `divider -> ${div?.labels.slice(0, 2).join(", ")}…`);
  const top = await rclick(".topbar");
  check(top?.prevented && top.labels.includes("Exit Hivemind Desktop"), "top bar -> dark top-bar menu");
  const field = await rclick("#composer");
  check(field?.prevented && field.labels.slice(0, 2).join() === "Copy,Select All" || field?.labels.includes("Paste"), `composer -> edit menu (${field?.labels.slice(0, 4).join(", ")})`);
  const user = await rclick("#chatList .msg.user .msg-bubble");
  check(user?.prevented && user.labels.includes("Copy message") && user.labels.includes("Panel"), "message -> its own menu + Panel ›");

  // ---- layout checks
  const lay = await evaluate(`(() => {
    const r = (el) => el.getBoundingClientRect();
    const chat = document.querySelector('#chatList'); const pane = document.querySelector('.dock-pane[data-active=chat] .dock-body') || chat.parentElement;
    const bubble = document.querySelector('#chatList .msg.user .msg-bubble'); const tiles = document.querySelector('#chatList .msg.user .att-tiles');
    const reply = document.querySelector('#chatList .msg.queen:last-of-type .msg-body'); const composer = document.querySelector('#composerBox');
    const t = [...tiles.querySelectorAll('img')].map((i) => { const b = r(i); return [Math.round(b.width), Math.round(b.height), i.complete && i.naturalWidth > 0]; });
    const overflowX = [...document.querySelectorAll('body *')].filter((e) => { const cs = getComputedStyle(e); return (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && e.scrollWidth > e.clientWidth + 1; }).map((e) => e.id || e.className).slice(0, 5);
    const bees = document.querySelector('#bees'); const qn = bees?.querySelector('.bz-queen .bz-name')?.textContent;
    return { paneW: Math.round(r(pane).width), chatW: Math.round(r(chat).width), chatL: Math.round(r(chat).left - r(pane).left), chatR: Math.round(r(pane).right - r(chat).right),
      bubbleRight: Math.round(r(chat).right - r(bubble).right), bubbleLeft: Math.round(r(bubble).left - r(chat).left), tilesAbove: r(tiles).bottom <= r(bubble).top + 1, tilesRight: Math.round(r(chat).right - r(tiles).right), t,
      replyLeft: Math.round(r(reply).left - r(chat).left), replyBorder: getComputedStyle(reply).borderTopWidth, worked: document.querySelector('#chatList .msg.queen .msg-steps .ms-sum')?.textContent || '',
      foot: document.querySelector('#chatList .msg.queen .msg-foot')?.textContent.trim() || '', composerW: Math.round(r(composer).width), composerC: Math.round((r(composer).left + r(composer).right) / 2 - (r(chat).left + r(chat).right) / 2),
      avatar: !!document.querySelector('#chatList .msg.user .avatar, #chatList .msg.user .msg-head'), queenName: qn, rawId: (bees?.innerText || '').includes('queen_mxiv'),
      docX: document.documentElement.scrollWidth - innerWidth, overflowX };
  })()`);
  check(lay.chatW <= 820 && (lay.paneW > 860 ? lay.chatL > 20 && Math.abs(lay.chatL - lay.chatR) <= 2 : lay.chatL <= 1), `centered reading column ${lay.chatW}px in a ${lay.paneW}px pane with ${lay.chatL}/${lay.chatR}px air gaps`);
  check(lay.paneW > 860, `proof layout gives the chat pane room for side gaps (${lay.paneW}px)`);
  check(lay.bubbleRight <= 26 && lay.bubbleLeft > 100, `user bubble right-aligned (right gap ${lay.bubbleRight}px)`);
  check(lay.tilesAbove && lay.tilesRight <= 26 && lay.t.length === 2 && lay.t.every(([w, h, ok]) => w === 52 && h === 52 && ok), `image tiles 52x52 perched above the bubble (${JSON.stringify(lay.t)})`);
  check(lay.replyLeft <= 26 && lay.replyBorder === "0px", "reply left-aligned and borderless");
  check(/^Worked for 2m 5s/.test(lay.worked), `"${lay.worked}" line above the reply`);
  check(/Queen Bee/.test(lay.foot) && /7d ago/.test(lay.foot), `muted footer: "${lay.foot}"`);
  check(lay.composerW <= 820 && Math.abs(lay.composerC) <= 2, `composer centered in the same column (${lay.composerW}px)`);
  check(!lay.avatar, "no 'Y You' avatar / header on user turns");
  check(lay.queenName === "Queen Bee" && !lay.rawId, `BEES Queen card reads "${lay.queenName}" (no raw id)`);
  check(lay.docX <= 0 && lay.overflowX.length === 0, `zero horizontal scrollbars ${lay.overflowX.join(",")}`);

  // ---- screenshot (privacy scan first)
  await evaluate("document.querySelectorAll('.ctx-menu').forEach((m) => m.remove()); document.activeElement?.blur?.(); true");
  await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: VW - 6, y: VH - 6 }); await sleep(400);
  const hit = leaks(await evaluate("document.documentElement.outerHTML"));
  check(hit.length === 0, `DOM privacy scan clean${hit.length ? ` (${hit.join(", ")})` : ""}`);
  if (!errors.length) {
    const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: VW, height: VH, scale: 1 } });
    fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, Buffer.from(data, "base64"));
    console.log(`screenshot ${outFile} (${Math.round(fs.statSync(outFile).size / 1024)} KB)`);
  }
} catch (e) { errors.push(String(e?.stack || e)); }
finally {
  try { ws?.close(); } catch { /* closed */ }
  killBrowser(); await sleep(500);
  try { await demo?.close(); } catch { /* closed */ }
  for (const d of [profile, demo?.dataDir]) for (let i = 0; i < 10 && d && fs.existsSync(d); i++) { try { fs.rmSync(d, { recursive: true, force: true }); break; } catch { await sleep(200); } }
  clearTimeout(hard);
}
for (const n of notes) console.log(n);
for (const e of errors) console.error(e);
console.log(errors.length ? `\nFAILED (${errors.length})` : `\nALL ${notes.length} CHECKS OK`);
process.exit(errors.length ? 1 : 0);
