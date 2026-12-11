// v1.2.9 honeycomb jigsaw probe: drives web/reveal.html in headless Chrome / Edge over the DevTools protocol (zero deps)
// exactly like the desktop shell does - a mocked Tauri bridge hands it the captured frame through the one-shot
// `reveal_frame_data` command and records `reveal_done` - and measures the canvas: transparent gaps, real 1:1 image
// slices in the landed pieces, and a final frame that is pixel-identical to the capture.
//
// Library: import { revealProbe, syntheticFrameJs } from "./reveal_probe.mjs"
// CLI (v1.2.9 visual proof):
//   node scripts/reveal_probe.mjs --proof <out.png> [--at 0.45]
//     boots the 100 % synthetic demo Hivemind Desktop (scripts/demo_server.mjs) at 1440x900, captures it as the frame,
//     then freezes reveal.html at that share of the timeline over a dark desktop backdrop (?preview=1) and saves a
//     full-window 1440x900 screenshot of the pieces flying in.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findBrowser, rmDirRetry, stopBrowser } from "./boot_probe.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** In-page JS (for the prelude) that renders a deterministic, high-entropy W x H test frame as a PNG Blob promise. */
export function syntheticFrameJs() {
  return `(() => {
    const W = Math.round(innerWidth * devicePixelRatio), H = Math.round(innerHeight * devicePixelRatio);
    const c = new OffscreenCanvas(W, H); const g = c.getContext("2d");
    const im = g.createImageData(W, H); const d = im.data;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4; const h = Math.imul(x * 73856093 ^ y * 19349663, 0x9e3779b1) >>> 0;
      d[i] = (x * 255 / W) ^ (h & 31); d[i + 1] = (y * 255 / H) ^ ((h >> 5) & 31); d[i + 2] = (h >> 10) & 255; d[i + 3] = 255;
    }
    g.putImageData(im, 0, 0);
    return c.convertToBlob({ type: "image/png" });
  })()`;
}

/** Mock of the shell bridge for reveal.html: one-shot reveal_frame_data (raw bytes, like tauri::ipc::Response). */
const shellMockJs = (frameExpr) => `(() => {
  const calls = []; const args = {}; let frame = ${frameExpr};
  window.__hmdShellCalls = calls; window.__hmdShellArgs = args;
  // reference copy for the measurements only (the page itself gets the frame exactly once)
  window.__hmdFrameCopy = Promise.resolve(frame).then((f) => (!f || f instanceof Blob ? f : fetch(f).then((r) => r.blob())));
  window.__TAURI_INTERNALS__ = { invoke: async (cmd, a) => {
    calls.push(cmd); (args[cmd] ||= []).push(a ?? null);
    if (cmd === "reveal_frame_data") {
      const f = await frame; frame = null; // handed out exactly once, then gone (like the Rust side)
      if (!f) throw new Error("no frame");
      return await (f instanceof Blob ? f : await (await fetch(f)).blob()).arrayBuffer();
    }
    return null;
  } };
})();`;

/**
 * Load `${baseUrl}/reveal.html${query}` and measure it.
 * @param {{ baseUrl: string, query?: string, frameJs?: string|null, shell?: boolean, viewport?: {width:number,height:number},
 *           dpr?: number, reducedMotion?: boolean, screenshot?: string|null, measure?: string|null, browserPath?: string,
 *           waitDone?: boolean, waitFrozen?: boolean, timeoutMs?: number }} o
 *   frameJs = in-page expression yielding the frame (Blob | Promise<Blob> | data URL); null = no frame at all
 *   measure = in-page expression evaluated (awaited) after the wait; its value is returned as `res.measure`
 */
export async function revealProbe({ baseUrl, query = "", frameJs = syntheticFrameJs(), shell = true, viewport = { width: 1440, height: 900 }, dpr = 1, reducedMotion = false, screenshot = null, measure = null, browserPath = findBrowser(), waitDone = true, waitFrozen = false, timeoutMs = 60000 } = {}) {
  if (!browserPath) throw new Error("No Chrome / Edge found (set CHROME_PATH)");
  const res = { exceptions: [], consoleErrors: [], state: null, done: null, shellCalls: [], shellArgs: {}, measure: null, screenshot: null, profileRemoved: false };
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-reveal-"));
  let browser = null; let ws = null;
  const hard = setTimeout(() => { res.exceptions.push("probe hard timeout"); try { ws?.close(); } catch { /* closed */ } stopBrowser(browser); }, timeoutMs);
  try {
    const { width: VW, height: VH } = viewport;
    browser = spawn(browserPath, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--hide-scrollbars", "--mute-audio", `--window-size=${VW},${VH}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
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
      if (msg.method === "Runtime.exceptionThrown") { const d = msg.params.exceptionDetails; res.exceptions.push(`${d?.exception?.description || d?.text} @${d?.url || ""}:${(d?.lineNumber ?? -1) + 1}`); }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") res.consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
      if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") res.consoleErrors.push(`[${msg.params.entry.source}] ${msg.params.entry.text} ${msg.params.entry.url || ""}`.trim());
    };
    const send = (method, params = {}, sid) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) })); });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
    const S = (m, p) => send(m, p, sessionId);
    await S("Runtime.enable"); await S("Page.enable"); await S("Log.enable");
    await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: dpr, mobile: false });
    await S("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: reducedMotion ? "reduce" : "no-preference" }] });
    // a real transparent surface (no white default page background), like the transparent desktop window
    await S("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    const evaluate = async (expression) => { const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(`evaluate: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; };
    const waitFor = async (expr, ms = 20000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await evaluate(expr)) return true; await sleep(50); } throw new Error(`timeout waiting for: ${expr}`); };
    const frameExpr = frameJs == null ? "null" : frameJs;
    await S("Page.addScriptToEvaluateOnNewDocument", { source: shell ? shellMockJs(frameExpr) : `window.__HMD_REVEAL_FRAME__ = ${frameExpr};` });
    await S("Page.navigate", { url: `${baseUrl}/reveal.html${query}` });
    await waitFor("document.readyState === 'complete' && !!window.__hmdReveal");
    if (waitFrozen) await waitFor("window.__hmdReveal.state.phase === 'frozen' || window.__hmdReveal.state.phase === 'done'", 20000);
    if (waitDone) res.done = await evaluate("window.__hmdReveal.done");
    res.state = await evaluate("({ ...window.__hmdReveal.state })");
    if (measure) res.measure = await evaluate(measure);
    res.shellCalls = await evaluate("window.__hmdShellCalls || []");
    res.shellArgs = await evaluate("window.__hmdShellArgs || {}");
    if (screenshot) {
      await sleep(150);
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

/**
 * In-page measurement of the jigsaw canvas against the original frame (await-able expression).
 * Returns { transparentShare, opaqueShare, landedChecked, landedExact, flyingChecked, flyingDisplaced, identical, diffPixels,
 *           bodyBg, htmlBg, canvasBg, canvasW, canvasH }.
 */
export const MEASURE_JS = `(async () => {
  const R = window.__hmdReveal; const cv = document.getElementById("jigsaw"); const g = cv.getContext("2d");
  const W = cv.width, H = cv.height; const got = g.getImageData(0, 0, W, H).data;
  const src = await (async () => { const blob = await (window.__hmdFrameCopy || window.__HMD_REVEAL_FRAME__); return blob ? createImageBitmap(blob, { colorSpaceConversion: "none" }) : null; })();
  let ref = null;
  if (src) { const c = document.createElement("canvas"); c.width = W; c.height = H; const rg = c.getContext("2d"); rg.drawImage(src, 0, 0); ref = rg.getImageData(0, 0, W, H).data; }
  let transparent = 0, opaque = 0; for (let i = 3; i < got.length; i += 4) { if (got[i] === 0) transparent++; else if (got[i] === 255) opaque++; }
  const px = (W * H);
  const out = { transparentShare: transparent / px, opaqueShare: opaque / px, canvasW: W, canvasH: H,
    bodyBg: getComputedStyle(document.body).backgroundColor, htmlBg: getComputedStyle(document.documentElement).backgroundColor, canvasBg: getComputedStyle(cv).backgroundColor,
    landedChecked: 0, landedExact: 0, flyingChecked: 0, flyingDisplaced: 0, identical: null, diffPixels: null };
  if (ref) {
    let diff = 0; for (let i = 0; i < got.length; i++) if (got[i] !== ref[i]) { diff++; }
    out.diffPixels = diff; out.identical = diff === 0;
    const [sx, sy] = R.scale || [1, 1]; const t = R.state.frozenAt;
    const { pieceState } = await import("./reveal.js");
    const all = t == null ? [] : (R.pieces || []).map((pc) => [pc, pieceState(pc, t)]);
    // pieces still in flight (drawn on top) - a landed piece is only checked where none of them covers it
    const flyingNow = all.filter(([, st]) => st.started && !st.landed).map(([pc, st]) => ({ x: (pc.x + st.ox) * sx, y: (pc.y + st.oy) * sy, r: 60 * st.scale * sx }));
    for (const [pc, st] of all) {
      const cx = Math.round(pc.x * sx), cy = Math.round(pc.y * sy); const r = Math.floor(0.55 * 58 * sx);
      if (cx - r < 0 || cy - r < 0 || cx + r >= W || cy + r >= H) continue;
      if (st.landed && flyingNow.some((f) => Math.hypot(f.x - cx, f.y - cy) < f.r + r * Math.SQRT2)) continue;
      let same = 0, n = 0;
      for (let y = cy - r; y <= cy + r; y += 3) for (let x = cx - r; x <= cx + r; x += 3) { const i = (y * W + x) * 4; n++; if (got[i] === ref[i] && got[i + 1] === ref[i + 1] && got[i + 2] === ref[i + 2] && got[i + 3] === ref[i + 3]) same++; }
      if (st.landed) { out.landedChecked++; if (same === n) out.landedExact++; }
      else if (st.started && st.p < 0.6) { out.flyingChecked++; if (same < n * 0.5) out.flyingDisplaced++; }
    }
  }
  return out;
})()`;

// ------------------------------------------------------------------ CLI: visual proof
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  if (args[0] !== "--proof" || !args[1]) { console.error("usage: node scripts/reveal_probe.mjs --proof <out.png> [--at 0.45]"); process.exit(2); }
  const out = path.resolve(args[1]);
  const at = args.includes("--at") ? Number(args[args.indexOf("--at") + 1]) : 0.45;
  const { startDemo } = await import("./demo_server.mjs");
  const { bootProbe } = await import("./boot_probe.mjs");
  const isWin = process.platform === "win32";
  const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
  const demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: ["acme-web-app", "billing-service", "design-system"] }, serverOptions: { requireAuth: true } });
  const frameTmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-frame-"));
  let ok = false;
  try {
    const { store } = demo.app;
    const th = Object.values(store.state.threads || {}).find((t) => (store.state.messages[t.id] || []).length) || null;
    // 1) the "live window": the real Hivemind Desktop UI on 100 % synthetic demo data, 1440x900
    const framePath = path.join(frameTmp, "frame.png");
    const boot = await bootProbe({ baseUrl: demo.url, token: demo.app.accessToken, shell: true, threadId: th?.id || null, screenshot: framePath });
    if (!boot.screenshot) throw new Error(`frame capture failed: ${boot.exceptions.join(" | ")}`);
    const b64 = fs.readFileSync(framePath).toString("base64");
    // 2) the jigsaw frozen mid-flight over a dark desktop backdrop
    const frameJs = `fetch("data:image/png;base64,${b64}").then((r) => r.blob())`;
    const r = await revealProbe({ baseUrl: demo.url, query: `?preview=1&seed=129&freeze=${at}`, frameJs, waitDone: false, waitFrozen: true, screenshot: out, measure: "({ ...window.__hmdReveal.state })" });
    const st = r.measure || {};
    console.log(`frame: real Hivemind Desktop UI (synthetic demo data), ${st.width}x${st.height}, ${st.pieces} hex pieces`);
    console.log(`frozen at ${Math.round(at * 100)} % of the ${st.totalMs} ms timeline (t=${st.frozenAt} ms): ${st.landed}/${st.pieces} pieces landed`);
    console.log(`screenshot: ${r.screenshot || "none"}`);
    ok = Boolean(r.screenshot) && r.exceptions.length === 0 && r.consoleErrors.length === 0 && st.landed > 0 && st.landed < st.pieces;
    if (!ok) console.log(JSON.stringify({ exceptions: r.exceptions, consoleErrors: r.consoleErrors }, null, 1));
  } finally {
    try { await demo.close(); } catch { /* closed */ }
    await rmDirRetry(demo.dataDir); await rmDirRetry(frameTmp);
  }
  process.exit(ok ? 0 : 1);
}
