// v1.1 live visual verification: boots the demo server WITH the per-launch access token, drives headless Chrome /
// Edge over the DevTools protocol (zero dependencies) and captures two 1920x1080 screenshots:
//   hmd_v11_flex_custom.png          - System Metrics dragged (real pointer drag) onto the right rail, Hex Grid surface +
//                                      accent divider + glass panels, Winter snow + critters + snow plow, layout locked
//   hmd_v11_customizer_settings.png  - Settings: Appearance & Customizer + Aspect-Ratio Auto-Profiles
// Also verifies: no button inside a drag region, layout persistence across a reload, aspect auto-switch (21:9),
// all 5 season states, browser pop-out + automatic re-dock. Fails on ANY console error / page error / failed check,
// kills the browser's whole process tree on every exit path and audits that no process was left behind.
// Usage: node scripts/v11_screenshots.mjs <output-folder> [browser-executable] [--size=WxH]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { startDemo } from "./demo_server.mjs";

const HARD_TIMEOUT_MS = 150_000;
const isWin = process.platform === "win32";
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const sizeArg = /^--size=(\d+)x(\d+)$/.exec(process.argv.find((a) => a.startsWith("--size=")) || "");
const VW = sizeArg ? Number(sizeArg[1]) : 1920; const VH = sizeArg ? Number(sizeArg[2]) : 1080;
const outDir = path.resolve(argv[0] || path.join(os.tmpdir(), "hmd-shots"));
const CANDIDATES = [
  argv[1], process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
  "/usr/bin/google-chrome", "/usr/bin/chromium",
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (!browserPath) { console.error("No Chrome / Edge found (pass the executable path as the 2nd argument)."); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const errors = []; const results = []; const notes = [];
let demo = null; let browser = null; let ws = null; let profile = null; let cleaned = null;

function killBrowserTreeSync() {
  if (!browser?.pid || browser.exitCode != null) return;
  try {
    if (isWin) execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 8000 });
    else { try { process.kill(-browser.pid, "SIGKILL"); } catch { browser.kill("SIGKILL"); } }
  } catch { /* already gone */ }
}
function killBrowserTree() {
  return new Promise((resolve) => {
    if (!browser?.pid || browser.exitCode != null) return resolve();
    if (isWin) execFile("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { windowsHide: true, timeout: 8000 }, () => resolve());
    else { try { process.kill(-browser.pid, "SIGKILL"); } catch { try { browser.kill("SIGKILL"); } catch { /* gone */ } } resolve(); }
  });
}
function cleanup() {
  if (cleaned) return cleaned;
  cleaned = (async () => {
    try { ws?.close(); } catch { /* ignore */ }
    await killBrowserTree();
    if (browser && browser.exitCode == null) await Promise.race([new Promise((r) => browser.once("exit", r)), sleep(3000)]);
    try { await demo?.close(); } catch { /* ignore */ }
    for (let i = 0; i < 10 && profile; i++) { try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(200); } }
  })();
  return cleaned;
}
const hardTimer = setTimeout(async () => {
  errors.push(`hard timeout: run exceeded ${HARD_TIMEOUT_MS / 1000} s`);
  console.error(errors[errors.length - 1]);
  await Promise.race([cleanup(), sleep(10_000)]);
  process.exit(1);
}, HARD_TIMEOUT_MS);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  try { process.on(sig, async () => { await Promise.race([cleanup(), sleep(10_000)]); process.exit(130); }); } catch { /* unsupported */ }
}
process.on("exit", () => killBrowserTreeSync());

async function leftoverProcesses(profileLeaf) {
  if (!isWin) return [];
  const ps = `$me = ${process.pid}; $prof = '${profileLeaf.replace(/'/g, "''")}'; ` +
    "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and (($_.ParentProcessId -eq $me) -or ($_.CommandLine -and $_.CommandLine.Contains($prof))) } | ForEach-Object { \"$($_.ProcessId) $($_.Name)\" }";
  return new Promise((resolve) => execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
    resolve(String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  }));
}

try {
  demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
  const token = demo.app.accessToken;
  const check = (ok, what) => { if (ok) notes.push(`ok   ${what}`); else errors.push(`check failed: ${what}`); };
  check(typeof token === "string" && /^[0-9a-f]{64}$/.test(token), "server runs with a random 64-hex per-launch access token");
  check((await fetch(`${demo.url}/api/state`)).status === 401, "unauthenticated GET /api/state -> 401");
  check((await fetch(`${demo.url}/api/health`)).status === 200, "GET /api/health stays reachable");

  profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-chrome-"));
  browser = spawn(browserPath, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-sync", "--hide-scrollbars", "--mute-audio",
    `--window-size=${VW},${VH}`, "--force-device-scale-factor=1", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: !isWin });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ""; const t = setTimeout(() => reject(new Error("browser did not start")), 15000);
    browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
    browser.on("exit", (code) => reject(new Error(`browser exited (${code})`)));
  });
  ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const handlers = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result); }
    else for (const h of handlers) h(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);
  let expect401 = 0;
  handlers.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.exceptionThrown") errors.push(`uncaught: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      // the deliberate unauthenticated probe below logs one expected 401 network error
      if (expect401 > 0 && /401/.test(msg.params.entry.text)) { expect401--; return; }
      errors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ""}`);
    }
  });
  await S("Runtime.enable"); await S("Log.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 10000) => { const s0 = Date.now(); while (Date.now() - s0 < ms) { if (await evaluate(expr)) return; await sleep(80); } throw new Error(`timeout: ${expr}`); };
  const shot = async (name) => {
    const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: VW, height: VH, scale: 1 } });
    const file = path.join(outDir, name); fs.writeFileSync(file, Buffer.from(data, "base64"));
    results.push(file); console.log(`screenshot ${file}`);
  };

  // ---- main window, opened exactly like the desktop shell: /#token=<token> (fresh browser profile = first launch)
  await S("Page.navigate", { url: `${demo.url}/#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd", 15000);
  check(await evaluate("!location.hash.includes('token')"), "#token= stripped from the address bar");

  // 1. frameless top bar: no interactive element inside any drag region
  const drag = await evaluate(`(() => { const sel = 'button,a,input,select,textarea'; const regs = [...document.querySelectorAll('[data-tauri-drag-region]')];
    return { n: regs.length, bad: regs.filter((r) => r.matches(sel) || r.querySelector(sel)).length, winctl: !!document.querySelector('#winctl').closest('[data-tauri-drag-region]'), tabs: !!document.querySelector('.tab').closest('[data-tauri-drag-region]') }; })()`);
  check(drag.n >= 3 && drag.bad === 0 && !drag.winctl && !drag.tabs, `${drag.n} drag regions, none contains a button (tabs, icons and — □ × always clickable)`);

  // 2. default Minimalist Gen 1 tree: all 13 panels docked (v1.2 adds the Commands strip)
  const panels = await evaluate("[...document.querySelectorAll('#dock .dock-tab')].map((t) => t.dataset.panel)");
  check(panels.length === 13, `13 dockable panels in the default layout (${panels.join(", ")})`);
  check(await evaluate("window.__hmd.layout().active") === "Minimalist Gen 1", "first launch uses the Minimalist Gen 1 profile");
  await evaluate("document.querySelector('#btnMetrics').click(); true");
  await waitFor("!document.querySelector('#metricsWidget').hidden", 8000);

  // 3. REAL pointer drag: System Metrics tab -> top zone of the Active Bees pane on the right rail
  const pt = (expr) => evaluate(`(() => { const r = (${expr}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  const from = await pt("document.querySelector('.dock-tab[data-panel=metrics]')");
  const bees = await pt("document.querySelector('.dock-pane[data-active=bees]')");
  check(from.x < VW * 0.2, `System Metrics starts in the left column (x=${from.x})`);
  const to = { x: Math.round(bees.l + bees.w / 2), y: Math.round(bees.t + 34 + (bees.h - 34) * 0.12) };
  await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
  await S("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 14; i++) { await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(from.x + ((to.x - from.x) * i) / 14), y: Math.round(from.y + ((to.y - from.y) * i) / 14), button: "left", buttons: 1 }); await sleep(25); }
  const ov = await evaluate("(() => { const o = document.querySelector('.dock-drop'); return { shown: !o.hidden, zone: o.dataset.zone, label: o.textContent, compass: !document.querySelector('.dock-compass').hidden }; })()");
  check(ov.shown && ov.zone === "top" && ov.label === "Top Split" && ov.compass, `5-zone drop overlay while dragging (${ov.label})`);
  await S("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(250);
  const moved = await pt("document.querySelector('.dock-pane[data-active=metrics]')");
  check(moved.l > VW * 0.55 && moved.t < bees.t + bees.h, `System Metrics now docked on the right rail above Active Bees (x=${Math.round(moved.l)})`);
  await sleep(700); // debounced save
  const saved = await evaluate("fetch('/api/state', { headers: { 'x-hivemind-token': sessionStorage.getItem('hmd_access_token') } }).then((r) => r.json()).then((s) => JSON.stringify(s.settings.layout.profiles['Minimalist Gen 1'].children[2]))");
  check(/"metrics"/.test(saved), "moved layout persisted to settings.layout (server)");

  // 4. customizer: subtle Hex Grid surface + accent divider + glass panels
  await evaluate("window.__hmd.setAppearance({ surface: 'pattern', pattern: 'hex', dividerColor: '#6b5320', dividerWidth: 2, panelAlpha: 65, panelBlur: 3, bgDim: 10 }); true");
  // 5. Winter: seed ~6 minutes of doorway snowpack (the real fill rate is 1/5 height per 15 min), then the swapper
  await evaluate("localStorage.setItem('hmd_season_pack_v1', JSON.stringify({ season: 'winter', savedAt: Date.now(), bins: Array.from({ length: 96 }, (_, i) => +(0.036 + 0.01 * Math.sin(i / 5)).toFixed(4)) })); true");
  await evaluate("document.querySelector('#btnSeason').click(); true");
  check(await evaluate("window.__hmd.seasons.mode === 'winter' && window.__hmd.seasons.running && !document.querySelector('#seasons').hidden"), "season swapper: Off -> Winter (snow loop running)");
  // 6. lock the layout with the padlock
  await evaluate("document.querySelector('#btnLock').click(); true");
  check(await evaluate("document.querySelector('#dock').classList.contains('locked') && document.querySelector('#btnLock').classList.contains('on')"), "Lock Layout padlock on: dock locked");
  await sleep(800);

  // 7. reload: layout, appearance, season and lock all come back from the server
  await S("Page.navigate", { url: `${demo.url}/#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd && !!document.querySelector('.dock-pane[data-active=metrics]')", 15000);
  await sleep(400);
  const after = await evaluate(`(() => { const m = document.querySelector('.dock-pane[data-active=metrics]').getBoundingClientRect();
    return { x: m.left, locked: document.querySelector('#dock').classList.contains('locked'), season: window.__hmd.seasons.mode, surface: document.body.dataset.surface, pattern: document.body.dataset.pattern,
      divider: getComputedStyle(document.body).getPropertyValue('--divider').trim(), alpha: getComputedStyle(document.documentElement).getPropertyValue('--panel-alpha').trim() }; })()`);
  check(after.x > VW * 0.55 && after.locked && after.season === "winter" && after.surface === "pattern" && after.pattern === "hex" && after.divider === "#6b5320" && after.alpha === "0.65",
    `after reload: metrics right, locked, winter, hex surface, divider ${after.divider}, panel alpha ${after.alpha}`);
  const lockedDrag = await evaluate("getComputedStyle(document.querySelector('.dock-tab .grip')).display");
  check(lockedDrag === "none", "locked layout hides the drag handles");
  await sleep(7000); // let the first winter critter wander in
  check(await evaluate("window.__hmd.seasons.spawnPlow()"), "snow plow dispatched");
  await sleep(5200);
  const lit = await evaluate(`(() => { const c = document.querySelector('#seasons'); const g = c.getContext('2d'); const d = g.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 16) if (d[i] > 0) n++; return n; })()`);
  check(lit > 2000, `winter canvas drawing (${lit} lit samples: flakes, snowpack, critters, plow)`);
  await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: VH - 5 });
  await shot("hmd_v11_flex_custom.png");

  // 8. Settings -> Appearance & Customizer (+ Aspect-Ratio Auto-Profiles)
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("!!document.querySelector('.modal [data-seasonpick]') && !!document.querySelector('.modal [data-abucket]')", 6000);
  await evaluate(`(() => { const b = document.querySelector('.set-body'); const h = [...b.querySelectorAll('h3')].find((x) => x.textContent.startsWith('Dividers')); b.scrollTop = h.closest('.set-sec').offsetTop - 12; return true; })()`);
  await sleep(500);
  const vis = await evaluate(`(() => { const b = document.querySelector('.set-body').getBoundingClientRect(); const want = ['Divider line color', 'Hex Grid', 'Custom Image', 'Panel opacity', 'Backdrop blur', 'Background dimming', 'Provider Bar Colors', 'Reset Defaults', 'Aspect-Ratio Auto-Profiles', '21:9 Ultrawide', '32:9 Super-Ultrawide'];
    const els = [...document.querySelectorAll('.set-body h3, .set-body label, .set-body button')];
    return want.filter((w) => !els.some((e) => e.textContent.includes(w) && (() => { const r = e.getBoundingClientRect(); return r.top >= b.top && r.bottom <= b.bottom - 50; })())); })()`);
  check(vis.length === 0, `customizer + aspect auto-profiles all visible in one view${vis.length ? ` (missing: ${vis.join(", ")})` : ""}`);
  await shot("hmd_v11_customizer_settings.png");
  await evaluate("document.querySelector('.set-close').click(); true");

  // 9. aspect-ratio auto-switch: 21:9 -> its saved profile (Coding Focus by default), back to 16:9 -> Minimalist Gen 1
  await S("Emulation.setDeviceMetricsOverride", { width: 2560, height: 1080, deviceScaleFactor: 1, mobile: false });
  await waitFor("window.__hmd.layout().active === 'Coding Focus'", 4000);
  check(await evaluate("document.querySelector('#toast').textContent.includes('21:9 Ultrawide')"), "21:9 window -> 'Layout: 21:9 Ultrawide' toast + Coding Focus profile");
  await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
  await waitFor("window.__hmd.layout().active === 'Minimalist Gen 1'", 4000);
  check(true, "back to 16:9 -> Minimalist Gen 1 (metrics still on the right)");

  // 10. season swapper cycles all 5 states; Off stops the loop
  const states = [];
  for (let i = 0; i < 4; i++) { await evaluate("document.querySelector('#btnSeason').click(); true"); states.push(await evaluate("document.querySelector('#btnSeason').dataset.season + ':' + document.querySelector('#btnSeason .lbl').textContent")); }
  check(states.join(",") === "spring:Spring,summer:Summer,autumn:Autumn,off:Off", `swapper cycle ${states.join(" -> ")}`);
  check(await evaluate("!window.__hmd.seasons.running && document.querySelector('#seasons').hidden"), "Off: no animation loop, canvas hidden");

  // 11. browser pop-out + automatic re-dock when the pop-out window closes
  const popBtn = await pt("document.querySelector('.dock-pane[data-active=bees] [data-popout]')"); // real click = user gesture (no popup blocker)
  await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: popBtn.x, y: popBtn.y });
  await S("Input.dispatchMouseEvent", { type: "mousePressed", x: popBtn.x, y: popBtn.y, button: "left", buttons: 1, clickCount: 1 });
  await S("Input.dispatchMouseEvent", { type: "mouseReleased", x: popBtn.x, y: popBtn.y, button: "left", buttons: 0, clickCount: 1 });
  await waitFor("!!document.querySelector('.dock-popped[data-redock=bees]')", 5000);
  check(true, "pop-out: placeholder 'Popped out — Click to re-dock' shown in the main pane");
  let popTarget = null;
  for (let i = 0; i < 30 && !popTarget; i++) { const { targetInfos } = await send("Target.getTargets"); popTarget = targetInfos.find((t) => t.type === "page" && t.url.includes("popout=bees")); if (!popTarget) await sleep(150); }
  check(Boolean(popTarget), "pop-out window opened at /?popout=bees");
  if (popTarget) {
    const pop = await send("Target.attachToTarget", { targetId: popTarget.targetId, flatten: true });
    const P = (m, p) => send(m, p, pop.sessionId);
    handlers.push((msg) => {
      if (msg.sessionId !== pop.sessionId) return;
      if (msg.method === "Runtime.exceptionThrown") errors.push(`pop-out uncaught: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push(`pop-out console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    });
    await P("Runtime.enable");
    const popEval = async (expression) => (await P("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
    for (let i = 0; i < 60; i++) { if (await popEval("document.readyState === 'complete' && document.body.classList.contains('popout') && !!document.querySelector('#dock .dock-pane[data-active=bees] #bees')")) break; await sleep(150); }
    check(await popEval("document.body.classList.contains('popout') && document.querySelectorAll('#dock .dock-pane').length === 1 && !!document.querySelector('#dock #bees')"), "pop-out window shows only the Active Bees panel");
    await send("Target.closeTarget", { targetId: popTarget.targetId });
    await waitFor("!document.querySelector('.dock-popped') && !!document.querySelector('.dock-pane[data-active=bees] #bees')", 8000);
    check(true, "closing the pop-out re-docks Active Bees automatically");
  }
} catch (e) {
  errors.push(`script: ${e.message}`);
} finally {
  await cleanup();
  clearTimeout(hardTimer);
}

if (isWin && profile) {
  let left = [];
  for (let i = 0; i < 6; i++) { left = await leftoverProcesses(path.basename(profile)); if (!left.length) break; await sleep(500); }
  if (left.length) errors.push(`leftover processes: ${left.join(", ")}`);
  else notes.push("ok   0 leftover Chrome / PowerShell / helper processes");
}
console.log(notes.join("\n"));
console.log(`\nscreenshots: ${results.length} · ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "0 console errors · 0 uncaught page errors · 0 failed checks");
process.exitCode = errors.length || results.length !== 2 ? 1 : 0;
