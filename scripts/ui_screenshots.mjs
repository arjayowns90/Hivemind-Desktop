// Live headless UI verification: boots the generic demo server on an ephemeral port, drives a headless
// Chrome / Edge over the DevTools protocol (Node's built-in WebSocket, zero dependencies), captures three
// 1920x1080 screenshots and fails on ANY console error or uncaught page error.
// Process hygiene: a hard overall timeout (90 s), the browser's WHOLE process tree is killed (taskkill /T /F on
// Windows) on success, error, timeout, SIGINT / SIGTERM / SIGHUP / SIGBREAK and process exit, and the run ends with an
// audit proving no browser / PowerShell / helper process was left behind.
// Usage: node scripts/ui_screenshots.mjs <output-folder> [browser-executable]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { startDemo } from "./demo_server.mjs";

const HARD_TIMEOUT_MS = 90_000;
const isWin = process.platform === "win32";
const outDir = path.resolve(process.argv[2] || path.join(os.tmpdir(), "hmd-shots"));
const CANDIDATES = [
  process.argv[3],
  process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (!browserPath) { console.error("No Chrome / Edge found (pass the executable path as the 2nd argument)."); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();

const errors = []; const results = []; const notes = [];
let demo = null; let browser = null; let ws = null; let profile = null; let cleaned = null;
const helperPids = new Set();

/** Kill the browser's whole process tree (sync variant for the 'exit' handler). */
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

/** Idempotent teardown: DevTools socket, browser tree, demo server (metrics helper + terminal), temp profile. */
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
  try { process.on(sig, async () => { console.error(`${sig}: cleaning up`); await Promise.race([cleanup(), sleep(10_000)]); process.exit(130); }); } catch { /* unsupported */ }
}
process.on("exit", () => killBrowserTreeSync());
process.on("uncaughtException", async (e) => { console.error(`uncaught: ${e?.stack || e}`); await Promise.race([cleanup(), sleep(10_000)]); process.exit(1); });

/** Processes left behind by this run: children of this Node process, or anything using the temp browser profile. */
async function leftoverProcesses(profileLeaf) {
  if (!isWin) return [];
  const ps = `$me = ${process.pid}; $prof = '${profileLeaf.replace(/'/g, "''")}'; ` +
    "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and (($_.ParentProcessId -eq $me) -or ($_.CommandLine -and $_.CommandLine.Contains($prof))) } | ForEach-Object { \"$($_.ProcessId) $($_.Name)\" }";
  return new Promise((resolve) => execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ps], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
    resolve(String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  }));
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

try {
  demo = await startDemo({ port: 0 });
  profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-chrome-"));
  browser = spawn(browserPath, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-sync", "--hide-scrollbars", "--mute-audio",
    "--window-size=1920,1080", "--force-device-scale-factor=1", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: !isWin });

  // DevTools endpoint from stderr ("DevTools listening on ws://...")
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
  handlers.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.exceptionThrown") errors.push(`uncaught: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ""}`);
  });
  await S("Runtime.enable"); await S("Log.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 10000) => { const s0 = Date.now(); while (Date.now() - s0 < ms) { if (await evaluate(expr)) return; await sleep(80); } throw new Error(`timeout: ${expr}`); };
  const check = (ok, what) => { if (ok) notes.push(`ok   ${what}`); else errors.push(`check failed: ${what}`); };
  const shot = async (name) => {
    await sleep(250);
    const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 1920, height: 1080, scale: 1 } });
    const file = path.join(outDir, name); fs.writeFileSync(file, Buffer.from(data, "base64"));
    results.push(file); console.log(`screenshot ${file}`);
  };
  const key = async (code, k = " ", type = "both") => {
    const vk = { Space: 32, ArrowLeft: 37, ArrowRight: 39, Enter: 13 }[code] || 0;
    if (type !== "up") await S("Input.dispatchKeyEvent", { type: "keyDown", code, key: k, windowsVirtualKeyCode: vk });
    if (type !== "down") await S("Input.dispatchKeyEvent", { type: "keyUp", code, key: k, windowsVirtualKeyCode: vk });
  };

  // ---- 1. main view (metrics ON before the page loads; a few live samples)
  await fetch(`${demo.url}/api/metrics/toggle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
  const gpuPid = demo.app.metrics.gpuSampler.pid; if (gpuPid) helperPids.add(gpuPid);
  await S("Page.navigate", { url: demo.url });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!document.querySelector('.wcard')");
  await evaluate("localStorage.clear(); true");
  await waitFor("document.querySelectorAll('#metricsWidget:not([hidden]) .m-big').length === 1");
  check(await evaluate("document.querySelector('.brand').textContent === 'Hivemind'"), "logo text is exactly 'Hivemind' (lowercase m)");
  check(await evaluate("document.querySelector('#voiceState').textContent === 'Ready' && document.querySelector('#voiceText').textContent.includes('Hold Space')"), "voice strip: Ready · Hold Space");
  await sleep(6000); // ~3 live samples at 2 s
  await shot("hmd_m3_minimal.png");

  // ---- 2. Diffs tab with a real code diff (strings + comments + numbers + HTML tags)
  await evaluate("document.querySelector('.tab[data-tab=diffs]').click(); true");
  await waitFor("[...document.querySelectorAll('#diffFileList li')].some((li) => li.dataset.path === 'src/session_verify.js')");
  await evaluate("document.querySelector('#diffFileList li[data-path=\"src/session_verify.js\"]').click(); true");
  await waitFor("document.querySelectorAll('#diffPre .dl.add').length >= 3");
  const diffInfo = await evaluate(`(() => { const pre = document.querySelector('#diffPre'); const t = pre.textContent;
    return { text: t, stray: /class=|<span|&lt;span|&quot;|&amp;/.test(t), str: pre.querySelectorAll('.str').length, com: pre.querySelectorAll('.com').length, num: pre.querySelectorAll('.num').length, kw: pre.querySelectorAll('.kw').length, foreign: [...pre.querySelectorAll('*')].filter((e) => e.tagName !== 'SPAN').length }; })()`);
  check(!diffInfo.stray && diffInfo.foreign === 0, "diff text has zero stray class= / markup and only <span> elements");
  check(diffInfo.text.includes('"expired <session>"') && diffInfo.text.includes("// allow 30 s of clock skew"), "diff shows raw quotes, <tags> and comments verbatim");
  check(diffInfo.str >= 3 && diffInfo.com >= 2 && diffInfo.num >= 3 && diffInfo.kw >= 3, `diff tinting: ${diffInfo.str} strings, ${diffInfo.com} comments, ${diffInfo.num} numbers, ${diffInfo.kw} keywords`);
  await shot("hmd_m3_diffs.png");
  await evaluate("document.querySelector('#diffFileList li[data-path=\"web/badge.html\"]').click(); true");
  await waitFor("document.querySelector('#diffPre').textContent.includes('live count')");
  // Exact check for both files: every rendered line's visible text == the raw `git diff` line (so any stray markup
  // would show up as a mismatch), and the only elements are our own spans.
  for (const file of ["src/session_verify.js", "web/badge.html"]) {
    const same = await evaluate(`(async () => {
      document.querySelector('#diffFileList li[data-path="${file}"]').click();
      const q = new URLSearchParams({ projectId: (await (await fetch('/api/state')).json()).activeProjectId, path: ${JSON.stringify(file)} });
      const raw = (await (await fetch('/api/git/diff?' + q)).json()).diff.split('\\n').slice(0, 5000);
      for (let i = 0; i < 50; i++) { await new Promise((r) => setTimeout(r, 40)); if (document.querySelectorAll('#diffPre .dl').length === raw.length) break; }
      const shown = [...document.querySelectorAll('#diffPre .dl')].map((e) => e.textContent);
      const spansOnly = [...document.querySelectorAll('#diffPre *')].every((e) => e.tagName === 'SPAN' && /^(dl( add| del| meta| hunk)?|str|com|num|kw)$/.test(e.className));
      return spansOnly && shown.length === raw.length && shown.every((t, i) => t === (raw[i] || ' '));
    })()`);
    check(same, `${file}: rendered diff text == raw git diff, line for line (zero stray markup)`);
  }

  // ---- 3. Arcade: every game module loads and renders without errors
  await evaluate("document.querySelector('.tab[data-tab=arcade]').click(); true");
  await waitFor("!!document.querySelector('#view-arcade:not([hidden]) canvas')");
  const titles = await evaluate("[...document.querySelectorAll('.arcade-bar [data-g]')].map((b) => b.textContent)");
  check(["Hive Pinball", "Swarm Invaders", "Honey Slice", "Flappy Bee", "Neon Brick Breaker"].every((t) => titles.includes(t)) && !titles.some((t) => /Galaga|Fruit Ninja|Space Cadet/.test(t)), `arcade titles: ${titles.join(", ")}`);
  for (const g of ["flappy", "pinball", "invaders", "slice", "diorama", "wave", "breakout"]) { await evaluate(`document.querySelector('[data-g=${g}]').click(); true`); await sleep(300); }
  await key("Space"); await sleep(300);

  // ---- 4. CLI terminal round-trip, then END NOW must stop the terminal session too
  await evaluate("document.querySelector('.tab[data-tab=terminal]').click(); true"); await sleep(200);
  if (isWin) {
    await evaluate("document.querySelector('[data-kind=powershell]').click(); true");
    await waitFor("!document.querySelector('#termInput').disabled", 15000);
    const termPid = await evaluate("fetch('/api/terminal/status').then((r) => r.json()).then((j) => j.session && j.session.pid)");
    if (termPid) helperPids.add(termPid);
    await evaluate("(() => { const i = document.querySelector('#termInput'); i.value = \"Write-Output ('ui' + '-term-ok')\"; document.querySelector('#termForm').requestSubmit(); return true; })()");
    await waitFor("document.querySelector('#termOut').textContent.includes('ui-term-ok')", 15000);
    const end = await (await fetch(`${demo.url}/api/protocol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ protocol: "end_now" }) })).json();
    await waitFor("document.querySelector('#termStop').disabled", 10000);
    check(end.terminalStopped === true && !pidAlive(termPid), "END NOW stopped the running CLI terminal session (process gone)");
    await fetch(`${demo.url}/api/protocol`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ protocol: "normal" }) });
  }

  // ---- 5. Board inspector + chat slash popover + Queen reply
  await evaluate("document.querySelector('.tab[data-tab=board]').click(); true"); await sleep(500);
  await evaluate("document.querySelector('.tasks tr[data-id=worker-token-audit]').click(); true");
  await waitFor("document.querySelectorAll('.inspector.open .scard').length === 3");
  await evaluate("document.querySelector('.tab[data-tab=chat]').click(); true"); await sleep(200);
  await evaluate("(() => { const c = document.querySelector('#composer'); c.focus(); c.value = '/'; c.selectionStart = c.selectionEnd = 1; c.dispatchEvent(new Event('input')); return true; })()");
  await waitFor("document.querySelectorAll('#slashPop:not([hidden]) .slash-item').length >= 14");
  await evaluate("(() => { const c = document.querySelector('#composer'); c.value = 'Summarize the auth wave status'; c.dispatchEvent(new Event('input')); document.querySelector('#btnSend').click(); return true; })()");
  await waitFor("[...document.querySelectorAll('.msg.queen .msg-body')].some((e) => e.textContent.includes('demo server'))", 10000);

  // ---- 6. Settings: Hardware & Anti-Lockup Guards + Voice (keys, mode, model, push-to-talk)
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("!!document.querySelector('[data-safety=minFreeRamGb]') && !!document.querySelector('[data-vmode]') && !!document.querySelector('[data-keysave=openai]')");
  await waitFor("[...document.querySelectorAll('[data-hw] .hw-spec')].length === 4", 10000);
  await waitFor("[...document.querySelectorAll('[data-keybadge]')].every((b) => b.textContent !== 'checking…')");
  const st = await evaluate(`(() => ({ ram: document.querySelector('[data-safety=minFreeRamGb]').value, gpu: document.querySelector('[data-safety=maxGpuPct]').value, vram: document.querySelector('[data-safety=maxVramPct]').value,
    heavy: document.querySelector('[data-safety-b=singleHeavyTask]').checked, par: document.querySelector('[data-safety=maxParallelWorkers]').value, cc: document.querySelector('[data-safety=claudeMaxConcurrent]').value,
    cd: document.querySelector('[data-safety=claudeCooldownSec]').value, mode: document.querySelector('[data-vmode]').value, model: document.querySelector('[data-vmodel]').value, mute: document.querySelector('[data-vmute]').value }))()`);
  check(st.ram === "6" && st.gpu === "85" && st.vram === "85" && st.heavy === true, "hardware guards shown with defaults 6 GB / 85 % / 85 % / single heavy ON");
  check(st.par === "6" && st.cc === "3" && st.cd === "5", "safety defaults 6 / 3 / 5 s shown");
  check(st.mode === "realtime" && st.model === "gpt-realtime-mini" && st.mute === "20", "voice tab: realtime · gpt-realtime-mini · auto-mute 20 s");
  await evaluate("(() => { const b = document.querySelector('.set-body'); b.style.scrollBehavior = 'auto'; b.scrollTop = document.querySelector('[data-content=hardware]').offsetTop - 14; document.querySelectorAll('[data-sec]').forEach((x) => x.classList.toggle('on', x.dataset.sec === 'hardware')); return true; })()");
  await sleep(300);
  await shot("hmd_m3_settings_voice.png");

  // live style switch round-trip (Command Center + palette, then back)
  await evaluate("document.querySelector('.set-body').scrollTop = 0; document.querySelector('.style-card[data-style=command]').click(); true");
  await waitFor("document.body.dataset.style === 'command'");
  await evaluate("document.querySelector('.swatch[data-pal=amethyst]').click(); true");
  await waitFor("document.body.dataset.palette === 'amethyst'");
  await evaluate("document.querySelector('.style-card[data-style=minimal]').click(); document.querySelector('.swatch[data-pal=obsidian]').click(); document.querySelector('.set-close').click(); true");
  await waitFor("document.body.dataset.style === 'minimal'");

  // ---- 7. metrics OFF stops the server sampler and its GPU helper
  await evaluate("document.querySelector('#btnMetrics').click(); true"); await sleep(400);
  check(await evaluate("document.querySelector('#metricsWidget').hidden"), "metrics widget hidden after toggle OFF");
  const m = await (await fetch(`${demo.url}/api/metrics`)).json();
  check(!m.enabled, "server metrics OFF after toggle");
} catch (e) {
  errors.push(`script: ${e.message}`);
} finally {
  await cleanup();
  clearTimeout(hardTimer);
}

// ---- leftover-process audit (browser tree, GPU helper, terminal, any child of this script)
if (isWin && profile) {
  let left = [];
  for (let i = 0; i < 6; i++) { left = await leftoverProcesses(path.basename(profile)); if (!left.length) break; await sleep(500); }
  if (left.length) errors.push(`leftover processes: ${left.join(", ")}`);
  else notes.push("ok   0 leftover Chrome / PowerShell / helper processes");
}
for (const pid of helperPids) if (pidAlive(pid)) errors.push(`helper process ${pid} still alive`);

console.log(notes.join("\n"));
console.log(`\nscreenshots: ${results.length} · ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "0 console errors · 0 uncaught page errors · 0 failed checks");
process.exitCode = errors.length || results.length !== 3 ? 1 : 0;
