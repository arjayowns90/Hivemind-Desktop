// v1.2.9 real-boot probe: loads the web UI exactly like the desktop app does — WITHOUT ?noReveal=1 — in headless
// Chrome / Edge over the DevTools protocol (zero deps), optionally with a mocked Tauri shell (window.__TAURI_INTERNALS__
// + the shell's `window.__HMD_REVEAL__ = 1` initialization script) so every IN_SHELL === true branch runs too. Waits for
// app.js to send the shell its one-shot `main_painted` signal (the cue for the honeycomb jigsaw capture) and reports
// uncaught exceptions, console errors, that no opaque reveal cover exists in the page any more, the dock's pane count
// and what the workspace shows.
//
// Library: import { bootProbe, findBrowser } from "./boot_probe.mjs"
// CLI (v1.2.9 proofs):
//   node scripts/boot_probe.mjs --real-state      read-only check against a TEMP COPY of the real state.json
//                                                 (%APPDATA%\HivemindDesktop\state.json; the copy is deleted afterwards)
//   node scripts/boot_probe.mjs --synthetic <out.png>   100 % synthetic demo data, 1440x900 full-window screenshot
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const isWin = process.platform === "win32";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findBrowser(explicit) {
  return [
    explicit, process.env.CHROME_PATH,
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  ].filter(Boolean).find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

/** Remove a directory Chrome may still hold locks in (Windows): retry until the handles are released. */
export async function rmDirRetry(dir, tries = 40) {
  for (let i = 0; i < tries && dir && fs.existsSync(dir); i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* locked: wait and retry */ }
    if (!fs.existsSync(dir)) return true;
    await sleep(250);
  }
  return !dir || !fs.existsSync(dir);
}

/** Kill the browser tree and wait for the process to really exit (so its profile folder unlocks). */
export async function stopBrowser(browser) {
  if (!browser || browser.exitCode != null || browser.signalCode != null) return;
  const exited = new Promise((r) => browser.once("exit", r));
  try {
    if (isWin) execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10000 });
    else browser.kill("SIGKILL");
  } catch { /* already gone */ }
  await Promise.race([exited, sleep(8000)]);
}

// Mock of the Tauri shell bridge (only `invoke` is used by the UI) + the shell's REVEAL_INIT_JS.
const SHELL_MOCK_JS = `(() => {
  window.__HMD_REVEAL__ = 1;
  const calls = [];
  const answers = { win_get_start_with_windows: false, win_set_window_effect: false, win_pick_folder: null };
  window.__hmdShellCalls = calls; window.__hmdShellArgs = {};
  window.__TAURI_INTERNALS__ = { invoke: (cmd, args) => { calls.push(cmd); (window.__hmdShellArgs[cmd] ||= []).push(args ?? null); return Promise.resolve(cmd in answers ? answers[cmd] : null); } };
})();`;

/**
 * Boot the UI at `${baseUrl}/` (never ?noReveal=1) and measure it.
 * @param {{ baseUrl: string, token?: string|null, shell?: boolean, threadId?: string|null, viewport?: {width:number,height:number},
 *           screenshot?: string|null, beforeShot?: (evaluate) => Promise<void>, browserPath?: string, timeoutMs?: number,
 *           prelude?: string }} o   prelude = extra JS evaluated before any page script (fault injection)
 */
export async function bootProbe({ baseUrl, token = null, shell = false, threadId = null, viewport = { width: 1440, height: 900 }, screenshot = null, beforeShot = null, browserPath = findBrowser(), timeoutMs = 60000, prelude: extraPrelude = "", reducedMotion = false } = {}) {
  if (!browserPath) throw new Error("No Chrome / Edge found (set CHROME_PATH)");
  const res = { exceptions: [], consoleErrors: [], mainPainted: null, coverAtBoot: null, canvasGone: false, panesCount: 0, projects: 0, threads: 0, chatMessages: 0, workspace: null, shellCalls: [], screenshot: null, profileRemoved: false };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-boot-"));
  let browser = null; let ws = null;
  const hard = setTimeout(() => { res.exceptions.push("probe hard timeout"); try { ws?.close(); } catch { /* closed */ } stopBrowser(browser); }, timeoutMs);
  try {
    const { width: VW, height: VH } = viewport;
    browser = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--hide-scrollbars", "--mute-audio", `--window-size=${VW},${VH}`, "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = ""; const t = setTimeout(() => reject(new Error("browser did not start")), 20000);
      browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
      browser.on("exit", (code) => { clearTimeout(t); reject(new Error(`browser exited (${code})`)); });
    });
    ws = new WebSocket(wsUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const pending = new Map(); let sessionId = null;
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result); return; }
      if (!sessionId || msg.sessionId !== sessionId) return;
      if (msg.method === "Runtime.exceptionThrown") { const d = msg.params.exceptionDetails; res.exceptions.push(`${d?.exception?.description || d?.text} @${d?.url || ""}:${(d?.lineNumber ?? -1) + 1}:${(d?.columnNumber ?? -1) + 1}`); }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") res.consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
      if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") res.consoleErrors.push(`[${msg.params.entry.source}] ${msg.params.entry.text} ${msg.params.entry.url || ""}`.trim());
    };
    const send = (method, params = {}, sid) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) })); });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
    const S = (m, p) => send(m, p, sessionId);
    await S("Runtime.enable"); await S("Page.enable"); await S("Log.enable");
    await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
    // the jigsaw must really be requested (not the reduced-motion skip) unless a test emulates reduced motion
    await S("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" }] });
    const evaluate = async (expression) => { const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; };
    const waitFor = async (expr, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expr)) return true; await sleep(80); } throw new Error(`timeout waiting for: ${expr}`); };

    const prelude = [
      // v1.2.7/v1.2.8 had an opaque cover canvas here; v1.2.9 must never have one (the jigsaw runs in reveal.html)
      `document.addEventListener("DOMContentLoaded", () => { window.__hmdCoverAtBoot = !!document.getElementById("hexRevealCanvas"); }, { once: true });`,
    ];
    if (threadId) prelude.push(`try { if (!sessionStorage.getItem("__hmdT")) { localStorage.setItem("hmd_thread", ${JSON.stringify(threadId)}); sessionStorage.setItem("__hmdT", "1"); } } catch {}`);
    if (shell) prelude.push(SHELL_MOCK_JS);
    if (extraPrelude) prelude.push(extraPrelude); // fault injection (tests)
    await S("Page.addScriptToEvaluateOnNewDocument", { source: prelude.join("\n") });

    // NOTE: plain "/" — never ?noReveal=1 (that flag short-circuits the reveal, so the real boot path would go untested)
    await S("Page.navigate", { url: `${baseUrl}/${token ? `#token=${encodeURIComponent(token)}` : ""}` });
    await waitFor("document.readyState === 'complete'");
    // app.js finished evaluating once window.__hmd exists (it is the last top-level statement)
    await waitFor("!!window.__hmd", 20000).catch((e) => res.exceptions.push(`app.js never finished evaluating (${e.message})`));
    res.coverAtBoot = await evaluate("window.__hmdCoverAtBoot === true");
    // inside the shell app.js sends `main_painted` once after its first real render (the shell then captures the
    // cloaked window 1:1 and plays the jigsaw in reveal.html); a plain browser never calls the shell
    if (shell) {
      await waitFor("(window.__hmdShellArgs?.main_painted || []).length > 0", 8000).catch(() => {});
      res.mainPainted = await evaluate("(window.__hmdShellArgs?.main_painted || [null])[0]");
      await sleep(5600); // past app.js's 5 s fallback: the signal must still have been sent exactly once
      res.mainPaintedCount = await evaluate("(window.__hmdShellArgs?.main_painted || []).length");
    }
    res.canvasGone = await evaluate("!document.getElementById('hexRevealCanvas') && !document.querySelector('canvas[id*=Reveal]')");
    // state + panes
    await waitFor("document.querySelectorAll('#dock .dock-pane').length > 0", 15000).catch(() => {});
    await sleep(1200); // SSE + first refresh settle
    if (threadId) await waitFor("document.querySelectorAll('#chatList .msg').length > 0", 10000).catch(() => {});
    Object.assign(res, await evaluate(`(() => {
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
      const dock = document.getElementById('dock'); const dr = dock ? dock.getBoundingClientRect() : { width: 0, height: 0 };
      const centre = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
      return {
        panesCount: document.querySelectorAll('#dock .dock-pane').length,
        visiblePanes: [...document.querySelectorAll('#dock .dock-pane')].filter(vis).length,
        projects: document.querySelectorAll('#threadList li.proj-group').length,
        threads: document.querySelectorAll('#threadList .thread, #threadList [data-thread], #threadList [data-id]').length,
        chatMessages: document.querySelectorAll('#chatList .msg').length,
        workspace: { dockW: Math.round(dr.width), dockH: Math.round(dr.height), centreTag: centre ? (centre.id || centre.tagName) : null, centreIsCover: centre?.id === 'hexRevealCanvas', textLen: (dock?.innerText || '').trim().length },
        shellCalls: [...new Set(window.__hmdShellCalls || [])],
      };
    })()`));
    if (screenshot) {
      if (beforeShot) await beforeShot(evaluate, S);
      await evaluate("document.activeElement?.blur?.(); true");
      await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: VW - 6, y: VH - 6 }); await sleep(500);
      const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: VW, height: VH, scale: 1 } });
      fs.mkdirSync(path.dirname(screenshot), { recursive: true }); fs.writeFileSync(screenshot, Buffer.from(data, "base64"));
      res.screenshot = screenshot;
    }
  } catch (e) { res.exceptions.push(`probe: ${e?.message || e}`); }
  finally {
    clearTimeout(hard);
    try { ws?.close(); } catch { /* closed */ }
    await stopBrowser(browser);
    res.profileRemoved = await rmDirRetry(profile);
  }
  return res;
}

/** Pass/fail list for a probe result (shared by the test and the CLI proofs). */
export function bootChecks(r, { minPanes = 6, needChat = false, needProjects = true, shell = false, motion = true } = {}) {
  const c = [];
  const add = (ok, what) => c.push({ ok: Boolean(ok), what });
  add(r.exceptions.length === 0, `0 uncaught exceptions${r.exceptions.length ? `: ${r.exceptions.join(" | ")}` : ""}`);
  add(r.consoleErrors.length === 0, `0 console errors${r.consoleErrors.length ? `: ${r.consoleErrors.join(" | ")}` : ""}`);
  if (shell) add(r.mainPainted && r.mainPainted.motion === motion && r.mainPaintedCount === 1, `main_painted sent exactly once with motion=${motion} (${JSON.stringify(r.mainPainted)} x${r.mainPaintedCount})`);
  add(r.coverAtBoot === false && r.canvasGone, "no opaque reveal cover in the main page (never at boot, never later)");
  add(r.panesCount >= minPanes, `panesCount = ${r.panesCount} (>= ${minPanes})`);
  add(r.workspace && r.workspace.dockW > 400 && r.workspace.dockH > 300 && !r.workspace.centreIsCover && r.workspace.textLen > 40, `workspace visible ${JSON.stringify(r.workspace)}`);
  if (needProjects) add(r.projects > 0, `projects loaded (${r.projects})`);
  if (needChat) add(r.chatMessages > 0, `chat loaded (${r.chatMessages} messages)`);
  add(r.profileRemoved, "temp Chrome profile removed after the browser exited");
  return c;
}

// ------------------------------------------------------------------ CLI proofs
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const mode = process.argv[2];
  const { startServer } = await import("../server/index.mjs");
  const runners = await import("../server/runners.mjs");
  const noRun = () => ({ runId: `probe_${Date.now().toString(36)}`, pid: null, promise: Promise.resolve({ ok: false, code: 1, text: "boot probe: no CLI is launched", steps: [] }) });
  const report = (label, checks, extra = []) => {
    console.log(`\n== ${label}`); for (const x of extra) console.log(`   ${x}`);
    for (const x of checks) console.log(`${x.ok ? "ok  " : "FAIL"} ${x.what}`);
    return checks.every((x) => x.ok);
  };
  let ok = false;
  if (mode === "--real-state") {
    // READ-ONLY: the real file is only ever read (copied); the server runs on a throwaway folder with every side effect
    // stubbed (no CLI discovery / runs, no scheduler, no live sync, no update check, an empty fake home folder).
    const real = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "HivemindDesktop", "state.json");
    if (!fs.existsSync(real)) { console.error("no real state.json found"); process.exit(2); }
    const beforeStat = fs.statSync(real); const beforeBytes = fs.readFileSync(real);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-realcopy-"));
    fs.copyFileSync(real, path.join(tmp, "state.json"));
    fs.mkdirSync(path.join(tmp, "home"), { recursive: true });
    let app = null; const extra = [];
    try {
      const st = JSON.parse(fs.readFileSync(path.join(tmp, "state.json"), "utf8").replace(/^\uFEFF/, ""));
      const threads = Object.values(st.threads || {}).length || (Array.isArray(st.threads) ? st.threads.length : 0);
      const msgsByThread = st.messages || {};
      const busiest = Object.entries(msgsByThread).sort((a, b) => (b[1]?.length || 0) - (a[1]?.length || 0))[0];
      extra.push(`temp copy: ${(beforeStat.size / 1024).toFixed(0)} KB, ${(st.projects || []).length} projects, ${threads} threads`);
      app = await startServer({
        port: 0, dataDir: tmp, swarmStatePath: path.join(tmp, "swarm.json"), homeDir: path.join(tmp, "home"), requireAuth: true,
        runners: { ...runners, startRun: noRun }, startScheduler: false, liveSyncOptions: false,
        discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {} }),
        updateFetch: async () => { throw new Error("offline probe"); }, ghAvailable: async () => false, openLocal: async () => ({ ok: false }),
        telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(tmp, `none-${k}`)])),
      });
      const r = await bootProbe({ baseUrl: app.url, token: app.accessToken, shell: true, threadId: busiest?.[0] || null });
      extra.push(`threads in sidebar: ${r.threads}, chat messages shown: ${r.chatMessages}, shell IPC calls: ${r.shellCalls.join(", ") || "none"}`);
      ok = report("real state.json (temp copy, mocked desktop shell, NO ?noReveal=1)", bootChecks(r, { needChat: Boolean(busiest), shell: true }), extra);
    } catch (e) { console.error(e); ok = false; }
    finally {
      try { await app?.close(); } catch { /* closed */ }
      const removed = await rmDirRetry(tmp);
      const untouched = Buffer.compare(beforeBytes, fs.readFileSync(real)) === 0;
      console.log(`${removed ? "ok  " : "FAIL"} temp copy deleted`); console.log(`${untouched ? "ok  " : "FAIL"} real state.json byte-identical (never written)`);
      ok = ok && removed && untouched;
    }
  } else if (mode === "--synthetic") {
    const out = path.resolve(process.argv[3] || path.join(ROOT, "docs", "screenshots", "v129_boot_proof.png"));
    const { startDemo } = await import("./demo_server.mjs");
    const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
    const demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: ["acme-web-app", "billing-service", "design-system"] }, serverOptions: { requireAuth: true } });
    try {
      const { store } = demo.app;
      const th = Object.values(store.state.threads || {}).find((t) => (store.state.messages[t.id] || []).length) || null;
      const r = await bootProbe({ baseUrl: demo.url, token: demo.app.accessToken, shell: true, threadId: th?.id || null, screenshot: out });
      ok = report("synthetic demo data, mocked desktop shell, NO ?noReveal=1, 1440x900", bootChecks(r, { needChat: Boolean(th), shell: true }), [`screenshot: ${r.screenshot || "none"}`]);
    } finally { try { await demo.close(); } catch { /* closed */ } await rmDirRetry(demo.dataDir); }
  } else { console.error("usage: node scripts/boot_probe.mjs --real-state | --synthetic <out.png>"); process.exit(2); }
  process.exit(ok ? 0 : 1);
}
