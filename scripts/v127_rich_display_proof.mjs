// v1.2.7 visual proof (1440x900, 100 % SYNTHETIC data): an imported Codex chat in the new "codex" style preset with
//  - the user's real pasted screenshot (saved as <dataDir>/attachments/imp_<sha256_16>.png) as a rounded preview above
//    the blue right-aligned bubble,
//  - an inline sandboxed visualization (sandbox="allow-scripts", per-file token, CSP-locked; the bar chart is drawn by
//    the offline renderer because Codex's own CDN module is blocked),
//  - the "Created 3 files" card (+41 / +37 / +23, View changes +101) under the reply,
//  - zero raw visualize markers, zero dead "Pasted image" placeholders and zero horizontal scrollbars.
// The synthetic Codex rollout + visualization live in the demo server's throwaway home folder and go through the real
// import API. Drives headless Chrome / Edge over the DevTools protocol (zero deps); the DOM is privacy-scanned first.
// Usage: node scripts/v127_rich_display_proof.mjs <output.png> [browser-executable]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDemo } from "./demo_server.mjs";
import { builtinTree } from "../web/flex_tree.js";
import { seedRichCodexChat, SHOT_W } from "./rich_chat_fixture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const VW = 1440; const VH = 900;
const outFile = path.resolve(argv[0] || path.join(ROOT, "docs", "screenshots", "v127_rich_display_proof.png"));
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

// ---- privacy guard (same rules as the v1.2.5 proof)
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

function killBrowser() { if (browser?.pid && browser.exitCode == null) { try { if (isWin) execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 8000 }); else browser.kill("SIGKILL"); } catch { /* gone */ } } }
process.on("exit", killBrowser);
const hard = setTimeout(() => { console.error("hard timeout"); killBrowser(); process.exit(1); }, 150_000);

try {
  const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
  demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: ["acme-web-app", "billing-service", "design-system"] }, serverOptions: { requireAuth: true } });
  const token = demo.app.accessToken; const { store } = demo.app;
  check(leaks(demo.dataDir).length === 0, "throwaway data folder path has no personal identifier");
  const home = path.join(demo.dataDir, "home");

  // ---- synthetic Codex chat: pasted screenshot + 3 new files + an inline visualization (shared fixture)
  const { SID } = seedRichCodexChat(home);
  const api = async (m, u, body) => { const r = await fetch(demo.url + u, { method: m, headers: { "x-hivemind-token": token, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }); if (!r.ok) throw new Error(`${m} ${u}: ${r.status} ${await r.text()}`); return r.json(); };
  const imp = await api("POST", "/api/import/chats", { items: [{ source: "codex", id: SID }] });
  check(imp.imported.length === 1, "synthetic Codex chat imported through POST /api/import/chats");
  const thId = imp.imported[0].id;
  const msgs = store.state.messages[thId];
  const att = msgs[0].meta.attachments?.[0];
  check(/^\/api\/attachments\/imp_[0-9a-f]{16}\.png$/.test(att?.url || "") && fs.existsSync(path.join(demo.dataDir, "attachments", att.url.split("/").pop())), `pasted screenshot saved as ${att?.url}`);
  check(msgs[1].meta.visualizations?.length === 1 && !/visualize|[\uE200-\uE202]/.test(msgs[1].text), "reply has 1 visualization and no raw marker text");
  check(msgs[1].meta.fileChanges?.map((f) => `${f.name}+${f.added}`).join(",") === "collect-timings.mjs+41,timings.json+37,README.md+23", "fileChanges: +41 / +37 / +23");
  await api("POST", "/api/settings", { style: "codex" });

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
  await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(thId)}); true`);
  await S("Page.navigate", { url: `${demo.url}/#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!window.__hmd && !!document.querySelector('#chatList .msg.user')", 15000);
  check(await evaluate("document.body.dataset.style === 'codex'"), "Codex style preset applied from #hmdBootstrap / state.json");
  // the frame reports its height once the offline renderer has drawn the bars
  await waitFor("(() => { const f = document.querySelector('#chatList iframe.viz-frame'); return f && f.getAttribute('src') && parseInt(f.style.height, 10) > 150 && parseInt(f.style.height, 10) < 600; })()", 15000);
  await sleep(900); // let the frame settle on its final reported height before positioning
  // the image's top edge at the top of the chat viewport (user bubble, chart and card all in one 1440x900 frame)
  await evaluate("(() => { const s = document.querySelector('#chatScroll'); const img = document.querySelector('#chatList .msg.user .att-tiles img'); s.scrollTop += img.getBoundingClientRect().top - s.getBoundingClientRect().top - 10; return true; })()");
  await sleep(700);

  const lay = await evaluate(`(() => {
    const r = (el) => el.getBoundingClientRect();
    const chat = document.querySelector('#chatList'); const scroller = document.querySelector('#chatScroll');
    const frame = chat.querySelector('iframe.viz-frame'); const img = chat.querySelector('.msg.user .att-tiles img');
    const bubble = chat.querySelector('.msg.user .msg-bubble'); const card = chat.querySelector('.fc-card'); const composer = document.querySelector('#composerBox');
    const overflowX = [...document.querySelectorAll('body *')].filter((e) => { const cs = getComputedStyle(e); return (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && e.scrollWidth > e.clientWidth + 1; }).map((e) => e.id || e.className).slice(0, 5);
    return {
      sandbox: frame.getAttribute('sandbox'), src: frame.getAttribute('src'), frameH: parseInt(frame.style.height, 10),
      imgOk: img.complete && img.naturalWidth === ${SHOT_W}, imgW: Math.round(r(img).width), imgAbove: r(img).bottom <= r(bubble).top + 1,
      bubbleBg: getComputedStyle(bubble).backgroundColor, bubbleRight: Math.round(r(chat).right - r(bubble).right),
      text: chat.innerText, cardHead: card?.querySelector('.fc-head')?.textContent, cardFoot: card?.querySelector('.fc-foot')?.textContent,
      rows: [...(card?.querySelectorAll('.fc-row') || [])].map((x) => x.textContent.replace(/\\s+/g, ' ').trim()),
      visibleTop: r(img).top >= r(scroller).top - 1, visibleBottom: r(card).bottom <= r(scroller).bottom,
      dims: { img: [Math.round(r(img).top), Math.round(r(img).bottom)], frame: [Math.round(r(frame).top), Math.round(r(frame).bottom)], card: [Math.round(r(card).top), Math.round(r(card).bottom)], scroller: [Math.round(r(scroller).top), Math.round(r(scroller).bottom)], composer: Math.round(r(composer).top) },
      docX: document.documentElement.scrollWidth - innerWidth, overflowX,
    };
  })()`);
  check(lay.sandbox === "allow-scripts", `iframe sandbox="${lay.sandbox}" (no allow-same-origin)`);
  check(/^\/api\/file\/viz\?/.test(lay.src) && !lay.src.includes(token), "iframe URL uses a per-file token, never the access token");
  check(lay.frameH > 150, `iframe auto-sized from the chart's postMessage height (${lay.frameH}px)`);
  check(lay.imgOk && lay.imgW > 150 && lay.imgAbove, `real pasted screenshot preview (${lay.imgW}px wide) above the bubble`);
  check(lay.bubbleBg === "rgb(37, 99, 235)" && lay.bubbleRight <= 30, `blue right-aligned Codex bubble (${lay.bubbleBg})`);
  check(!/Pasted image/.test(lay.text) && !/visualize\{|\[\[visualize|[\uE200-\uE202]/.test(lay.text), "no dead 'Pasted image' text, no raw visualize / cite markers");
  check(lay.cardHead === "Created 3 files" && /\+101/.test(lay.cardFoot || "") && lay.rows.join(" | ").replace(/\s+/g, "") === "<>collect-timings.mjs+41|<>timings.json+37|<>README.md+23", `card: ${lay.cardHead} · ${lay.rows.join(" | ")} · ${lay.cardFoot}`);
  check(lay.visibleTop && lay.visibleBottom, `image, chart and card all inside the 1440x900 window ${JSON.stringify(lay.dims)}`);
  check(lay.docX <= 0 && lay.overflowX.length === 0, `zero horizontal scrollbars ${lay.overflowX.join(",")}`);

  // ---- screenshot (privacy scan first)
  await evaluate("document.activeElement?.blur?.(); true");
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
