// Milestone 4 live visual verification: boots the demo server WITH the per-launch access token, drives headless
// Chrome / Edge over the DevTools protocol (zero dependencies) and captures two 1920x1080 screenshots:
//   hmd_m4_splash_live.png  - web/splash.html?preview=1 (alpha-cutout hive, animated pixel bees, trails, loader)
//   hmd_m4_main_final.png   - the main UI opened exactly like the desktop shell does it (/#token=<token>)
// Fails on ANY console error / uncaught page error / failed check, kills the browser's whole process tree on every
// exit path and ends with an audit proving no browser / PowerShell / helper process was left behind.
// Usage: node scripts/m4_screenshots.mjs <output-folder> [browser-executable] [--size=WxH]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { startDemo } from "./demo_server.mjs";

const HARD_TIMEOUT_MS = 90_000;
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

  // ---- 1. animated transparent splash (preview backdrop)
  await S("Page.navigate", { url: `${demo.url}/splash.html?preview=1` });
  await waitFor("document.readyState === 'complete' && document.querySelector('#hive').complete && document.querySelector('#hive').naturalWidth > 0");
  await waitFor("document.querySelector('#status').textContent.includes('online')", 10000);
  await sleep(3800); // let the swarm spread out from the edges
  const sp = await evaluate(`(() => {
    const c = document.querySelector('#bee-canvas'); const g = c.getContext('2d'); const d = g.getImageData(0, 0, c.width, c.height).data;
    let lit = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) lit++;
    const cs = getComputedStyle(document.documentElement).backgroundColor; const hero = document.querySelector('#hive').getBoundingClientRect();
    return { lit, htmlBg: cs, w: Math.round(hero.width), h: Math.round(hero.height), bar: document.querySelector('#barFill').style.width, pulse: getComputedStyle(document.querySelector('.glow')).animationName };
  })()`);
  check(sp.lit > 150, `bee canvas is drawing (${sp.lit} lit pixels: bees, trails, honey shimmer)`);
  check(sp.htmlBg === "rgba(0, 0, 0, 0)", "splash <html> background is transparent");
  check(sp.pulse === "hivePulse", "hivePulse glow animation running");
  check(sp.w > 400 && sp.h > 400, `hero image laid out ${sp.w}x${sp.h}`);
  const moved = await evaluate(`(async () => { const c = document.querySelector('#bee-canvas'); const g = c.getContext('2d');
    const a = g.getImageData(0, 0, c.width, c.height).data.slice(); await new Promise((r) => setTimeout(r, 120));
    const b = g.getImageData(0, 0, c.width, c.height).data; let diff = 0; for (let i = 3; i < a.length; i += 4) if (a[i] !== b[i]) diff++; return diff; })()`);
  check(moved > 20, `bees animate between frames (${moved} pixels changed in 120 ms)`);
  await shot("hmd_m4_splash_live.png");

  // ---- 2. main window, opened exactly like the desktop shell: /#token=<token>
  await S("Page.navigate", { url: `${demo.url}/#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!document.querySelector('.wcard')", 15000);
  await evaluate("localStorage.clear(); true");
  check(await evaluate("!location.hash.includes('token') && !location.href.includes(" + JSON.stringify(token) + ")"), "#token= stripped from the address bar (history.replaceState)");
  check(await evaluate("history.length >= 1 && sessionStorage.getItem('hmd_access_token') === " + JSON.stringify(token)), "token kept for this window only (sessionStorage)");
  check(await evaluate("document.querySelector('.brand').textContent === 'Hivemind'"), "logo text is exactly 'Hivemind' (lowercase m)");
  expect401 = 1;
  check(await evaluate("fetch('/api/state').then((r) => r.status)") === 401, "page fetch WITHOUT the token header -> 401");
  check(await evaluate("fetch('/api/state', { headers: { 'x-hivemind-token': sessionStorage.getItem('hmd_access_token') } }).then((r) => r.status)") === 200, "page fetch WITH X-Hivemind-Token -> 200");
  await waitFor("!document.querySelector('#diffBadge').hidden && Number(document.querySelector('#diffBadge').textContent) > 0", 15000);
  // hover the Diffs tab so its label expands next to the badge, then measure: badge must never overlap the label
  const tabBox = await evaluate("(() => { const r = document.querySelector('.tab[data-tab=diffs]').getBoundingClientRect(); return { x: r.left + 12, y: r.top + r.height / 2 }; })()");
  await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: tabBox.x, y: tabBox.y });
  await sleep(700);
  const badge = await evaluate(`(() => { const l = document.querySelector('.tab[data-tab=diffs] .lbl').getBoundingClientRect(); const b = document.querySelector('#diffBadge').getBoundingClientRect();
    return { lblRight: l.right, badgeLeft: b.left, lblW: l.width, text: document.querySelector('#diffBadge').textContent }; })()`);
  check(badge.lblW > 20 && badge.badgeLeft >= badge.lblRight + 3, `Diffs badge '${badge.text}' sits ${Math.round(badge.badgeLeft - badge.lblRight)} px right of the label (no overlap)`);
  await sleep(2500);
  await shot("hmd_m4_main_final.png");
  await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: VH - 5 });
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
