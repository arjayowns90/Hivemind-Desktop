// Full-window (1440x900) GitHub visual gallery screenshots for Hivemind Desktop v2.5.0+ (13..30).
// 100% SYNTHETIC data in a throwaway Public temp directory, strict DOM privacy scan before every capture.
// Usage: node scripts/v250_gallery_screenshots.mjs [output-folder] [browser-executable]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDemo } from "./demo_server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const VW = 1440;
const VH = 900;
const outDir = path.resolve(argv[0] || path.join(ROOT, "docs", "screenshots"));
const CANDIDATES = [
  argv[1], process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  "/usr/bin/google-chrome", "/usr/bin/chromium",
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (!browserPath) { console.error("No Chrome / Edge found."); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t, "utf8"); };

const GENERIC_ACCOUNTS = new Set(["user", "users", "admin", "administrator", "root", "runner", "runneradmin", "test", "tester", "dev", "developer", "node", "build", "builder", "owner", "default", "guest", "public", "home", "desktop", "vagrant", "ubuntu", "docker", "app", "hivemind", "your", "name", "demo"]);
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function privacyRules() {
  const terms = new Set();
  const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !GENERIC_ACCOUNTS.has(t) && !/\s/.test(t)) terms.add(t); };
  try { add(os.userInfo().username); } catch { /* ignore */ }
  add(path.basename(os.homedir()));
  const git = (k) => { try { return execFileSync("git", ["config", "--get", k], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true }).trim(); } catch { return ""; } };
  const name = git("user.name"); add(name); name.split(/[\s._-]+/).forEach(add);
  add(git("user.email").split("@")[0]);
  const rules = [
    { why: "user-profile path", re: /[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|Default\b|<|%|\$)[A-Za-z0-9]/i },
    { why: "private drive path", re: /\b[D-Z]:[\\/]+[A-Za-z0-9]/ },
  ];
  for (const t of terms) rules.push({ why: `identity term #${rules.length}`, re: t.length >= 5 ? new RegExp(reEsc(t), "i") : new RegExp(`\\b${reEsc(t)}\\b`, "i") });
  for (const p of [os.homedir(), ROOT]) for (const v of [p, p.replace(/\\/g, "/")]) if (v.length >= 4) rules.push({ why: "home/repo path", re: new RegExp(reEsc(v), "i") });
  return rules;
}
const PRIVACY = privacyRules();
const leaks = (text) => PRIVACY.filter((r) => r.re.test(text)).map((r) => r.why);

function seedSyntheticStore(homeDir, dataDir, projectDir) {
  const skill = (name, desc, body) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n\n${body}\n`;
  write(path.join(homeDir, ".claude", "skills", "code-review", "SKILL.md"), skill("code-review", "Score diffs for correctness, edge cases, and security.", "Review every hunk carefully."));
  write(path.join(homeDir, ".gemini", "config", "skills", "test-writer", "SKILL.md"), skill("test-writer", "Write fast deterministic unit tests matching project style.", "Keep tests offline and fast."));
  write(path.join(homeDir, ".codex", "skills", "perf-audit", "SKILL.md"), skill("perf-audit", "Profile hot loops, allocations, and I/O bottlenecks.", "Measure before optimizing."));
  write(path.join(projectDir, ".agents", "skills", "docs-polish", "SKILL.md"), skill("docs-polish", "Tighten README and release notes in plain English.", "Use short active bullets."));
  write(path.join(homeDir, ".claude", "CLAUDE.md"), "# Coding Guidelines (Demo)\n\n- Keep changes minimal and tested.\n");
  write(path.join(projectDir, "AGENTS.md"), "# acme-web-app Rules (Demo)\n\n- Run tests before shipping.\n");

  // Synthetic Claude plugin directory cache (100% fake showcase entries)
  const listings = [
    { id: "plugin_demo_01", name: "frontend-design", summary: "Production-grade UI/UX design system skills and component review workflows.", release: { version: "1.2.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/anthropics/claude-plugins-official", path: "plugins/frontend-design", reviewed_commit: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_02", name: "engineering", summary: "Streamline engineering workflows: standups, code reviews, architecture docs, and incident triage.", release: { version: "1.4.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/anthropics/knowledge-work-plugins", path: "engineering", reviewed_commit: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_03", name: "feature-dev", summary: "Guided feature development with codebase exploration, architecture planning, and quality review.", release: { version: "1.1.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/anthropics/claude-plugins-official", path: "plugins/feature-dev", reviewed_commit: "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_04", name: "design-critique", summary: "Accelerate design workflows: critique, token consistency, accessibility audits, and handoff.", release: { version: "1.3.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/anthropics/knowledge-work-plugins", path: "design", reviewed_commit: "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_05", name: "Superpowers", summary: "Core skills library: TDD, systematic debugging, verification gates, and collaboration patterns.", release: { version: "7.1.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/obra/superpowers", reviewed_commit: "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_06", name: "Playwright", summary: "Browser automation, end-to-end UI testing, trace inspection, and visual assertions.", release: { version: "2.3.1" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/microsoft/playwright-plugin", reviewed_commit: "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_07", name: "Vercel", summary: "Build, preview, and deploy web apps and AI agents with edge diagnostics and logs.", release: { version: "0.58.3" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/vercel/vercel-plugin", reviewed_commit: "1122334455667788990011223344556677889900" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_08", name: "Unreal Engine Skills", summary: "Control Unreal Editor directly via MCP: scene inspection, assets, materials, and build helpers.", release: { version: "1.0.4" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/epicgames/unreal-engine-skills", reviewed_commit: "2233445566778899001122334455667788990011" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_09", name: "Canva", summary: "Create, edit, resize, and brand-check marketing and UI assets through the Canva MCP server.", release: { version: "1.3.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/canva-sdks/canva-skills", reviewed_commit: "3344556677889900112233445566778899001122" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_10", name: "Supabase", summary: "Database schema migrations, SQL debugging, RLS audits, and edge functions.", release: { version: "2.1.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/supabase/agent-skills", reviewed_commit: "4455667788990011223344556677889900112233" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_11", name: "Community Draft Helper", summary: "Experimental community skill pack for changelog drafting.", release: { version: "0.2.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/example/community-draft" } }, checks: { review: { state: "none" } } },
  ];
  const entryNames = {
    plugin_demo_01: "frontend-design", plugin_demo_02: "engineering", plugin_demo_03: "feature-dev", plugin_demo_04: "design-critique",
    plugin_demo_05: "superpowers", plugin_demo_06: "playwright", plugin_demo_07: "vercel", plugin_demo_08: "unreal-engine-skills",
    plugin_demo_09: "canva", plugin_demo_10: "supabase", plugin_demo_11: "community-draft",
  };
  write(path.join(homeDir, ".claude", "plugins", "plugin-directory-cache-v2.json"), JSON.stringify({ schemaVersion: 2, fetchedAt: new Date().toISOString(), listings, entryNames }, null, 2));

  // Synthetic sanitized cli_plugins_cache.json so Browse + Your Plugins look rich immediately
  const now = Date.now();
  write(path.join(dataDir, "cli_plugins_cache.json"), JSON.stringify({
    schema: 1, savedAt: now,
    clis: {
      claude: {
        probedAt: now - 60_000, availableAt: now - 60_000,
        installed: [
          { id: "superpowers@anthropic-plugin-directory", name: "Superpowers", marketplace: "anthropic-plugin-directory", version: "7.1.0", enabled: true },
          { id: "frontend-design@anthropic-plugin-directory", name: "frontend-design", marketplace: "anthropic-plugin-directory", version: "1.2.0", enabled: true },
        ],
        builtin: [
          { id: "cc-plugin-agents-md@builtin", name: "AGENTS.md", marketplace: "builtin", version: "unknown", enabled: true },
        ],
        available: listings.slice(0, 10).map((l) => ({
          pluginId: `${entryNames[l.id]}@anthropic-plugin-directory`,
          name: l.name, marketplace: "anthropic-plugin-directory",
          version: l.release.version, sha: l.source.repository.reviewed_commit,
        })),
      },
      agy: {
        probedAt: now - 90_000, availableAt: null,
        installed: [
          { id: "chrome-devtools-plugin", name: "Chrome DevTools", marketplace: "antigravity-plugins-official", version: "1.14.0", enabled: true },
          { id: "cloudflare", name: "Cloudflare Workers", marketplace: "antigravity-plugins-official", version: "1.6.0", enabled: true },
        ],
        builtin: [], available: null,
      },
      codex: {
        probedAt: now - 120_000, availableAt: null,
        installed: [
          { id: "openai-docs@codex-official", name: "OpenAI Docs", marketplace: "codex-official", version: "1.1.0", enabled: true },
        ],
        builtin: [], available: null,
      },
    },
  }, null, 2));

  // Synthetic CLI watcher + models cache so CLI & Model Updates looks 100% realistic
  write(path.join(dataDir, "cli_watcher_state.json"), JSON.stringify({
    schema: 1, autoUpdateEnabled: false,
    clis: {
      claude: { version: "2.1.347", channel: "native", checkedAt: now - 120_000, status: "ok" },
      codex: { version: "0.178.0", channel: "native", checkedAt: now - 120_000, status: "ok" },
      agy: { version: "1.6.1", channel: "native", checkedAt: now - 120_000, status: "ok" },
    },
  }, null, 2));
}

const SETTLE = `new Promise((r) => (document.fonts ? document.fonts.ready : Promise.resolve()).then(() => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))`;
let demo = null; let browser = null; let ws = null; let profile = null; let demoBaseDir = null;

function killBrowserSync() {
  if (!browser?.pid || browser.exitCode != null) return;
  try {
    if (isWin) execFileSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 8000 });
    else process.kill(-browser.pid, "SIGKILL");
  } catch { /* ignore */ }
}
process.on("exit", killBrowserSync);

try {
  const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
  demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true } });
  demoBaseDir = path.dirname(demo.dataDir);
  seedSyntheticStore(demo.homeDir, demo.dataDir, demo.projectDir);
  const token = demo.app.accessToken;
  const hdr = { "content-type": "application/json", "x-hivemind-token": token };
  const apiCall = async (p, body) => {
    const r = await fetch(`${demo.url}${p}`, { method: body ? "POST" : "GET", headers: hdr, body: body ? JSON.stringify(body) : undefined });
    return r.json().catch(() => ({}));
  };
  await apiCall("/api/extensions/mcp", { action: "upsert", name: "docs-search", url: "http://127.0.0.1:8765/mcp", env: { API_TOKEN: "demo-secret" } });
  // Seed a couple of saved Browser Approval origins so Safety & Permissions looks populated
  await apiCall("/api/agent-browser/permissions", { allowAllOrigins: false, allowAllDownloads: false });
  demo.app.store.setBrowserApprovals({ allowAllOrigins: false, allowAllDownloads: false, allowedOrigins: ["https://docs.example.com", "https://github.com"], allowedDownloadOrigins: ["https://releases.example.com"] });

  profile = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-gal-"));
  browser = spawn(browserPath, [
    "--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-extensions", "--disable-background-networking", "--disable-sync", "--hide-scrollbars", "--mute-audio",
    `--window-size=${VW},${VH}`, "--force-device-scale-factor=1", "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: !isWin });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ""; const t = setTimeout(() => reject(new Error("browser timeout")), 15000);
    browser.stderr.on("data", (c) => { buf += c; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) { clearTimeout(t); resolve(m[1]); } });
    browser.on("exit", (code) => reject(new Error(`browser exited ${code}`)));
  });
  ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let cid = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); } };
  const send = (method, params = {}, sid) => new Promise((resolve, reject) => { const i = ++cid; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params, ...(sid ? { sessionId: sid } : {}) })); });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);
  await S("Runtime.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });

  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 10000) => { const s0 = Date.now(); while (Date.now() - s0 < ms) { if (await evaluate(expr)) return true; await sleep(80); } return false; };

  await S("Page.navigate", { url: `${demo.url}/?noReveal=1#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd", 15000);
  await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(demo.threadId)}); true`);
  await sleep(300);

  const shot = async (name) => {
    await evaluate(SETTLE);
    await sleep(250);
    const html = await evaluate("document.documentElement.outerHTML");
    const hit = leaks(html);
    if (hit.length) throw new Error(`PRIVACY LEAK in ${name}: ${hit.join(", ")}`);
    const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: VW, height: VH, scale: 1 } });
    const file = path.join(outDir, name);
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    console.log(`captured ${name} (${Math.round(fs.statSync(file).size / 1024)} KB)`);
  };

  const openSettings = async (secId, readyExpr = "true") => {
    await evaluate(`(() => {
      const m = document.querySelector('#modalBack');
      if (!m || m.hidden) document.querySelector('#btnSettings')?.click();
      return true;
    })()`);
    await waitFor("!document.querySelector('#modalBack').hidden", 6000);
    await evaluate(`(() => {
      const btn = document.querySelector('#modalBack [data-sec="${secId}"], #modalBack [data-leaf="${secId}"]');
      if (btn) btn.click();
      return !!btn;
    })()`);
    await waitFor(readyExpr, 6000);
    await sleep(350);
  };

  const closeSettings = async () => {
    await evaluate("(() => { const x = document.querySelector('#modalBack .m-close, #modalBack [data-close]'); if (x) x.click(); else { const m = document.querySelector('#modalBack'); if (m) m.hidden = true; } return true; })()");
    await sleep(200);
  };

  // 13. NEW v2.5.0: Plugins & Skills Storefront (Browse tab)
  await openSettings("extensions", "!!document.querySelector('.plg-store .plg-card')");
  await shot("13-plugins-skills-store.png");

  // 14. NEW v2.5.0: CLI & Model Updates screen
  await openSettings("cli_updates", "!!document.querySelector('[data-cliu-root]') && !document.querySelector('[data-cliu-loading]')");
  await sleep(400);
  await shot("14-cli-model-updates.png");

  // 21. Settings › Storage & Cleanup
  await openSettings("storage", "!!document.querySelector('[data-storage-panel], .stg-sec, #modalBack h3')");
  await sleep(400);
  await shot("21-storage-cleanup.png");

  // 22. Settings › Safety & Permissions
  await openSettings("safety", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("22-safety-permissions.png");

  // 23. Settings › Voice & Read Aloud
  await openSettings("voice", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("23-voice-audio.png");

  // 24. Settings › Backup, Sync & Peers
  await openSettings("backup_sync", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("24-backup-sync-peers.png");

  // 25. Settings › Remote Companion
  await openSettings("remote_companion", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("25-remote-companion.png");

  // 26. Settings › Saved Workflows
  await openSettings("workflows", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("26-workflows.png");

  // 27. Settings › Rules
  await openSettings("rules", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("27-rules-editor.png");

  // 28. Settings › AI Head
  await openSettings("ai_head", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("28-ai-head-settings.png");

  // 29. Settings › Smart Routing & Coordinator
  await openSettings("routing", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("29-routing-models.png");

  // 30. Settings › Keybinds & Shortcuts
  await openSettings("keybinds", "!!document.querySelector('#modalBack h3')");
  await sleep(300);
  await shot("30-keybinds-shortcuts.png");

  await closeSettings();

  // Stage Tabs: Diffs, Terminal, Board, Scheduled, Sketch, Arcade
  const clickTab = async (tab, file) => {
    const ok = await evaluate(`(() => { const t = document.querySelector('#tabs .tab[data-tab="${tab}"]'); if (!t) return false; t.click(); return true; })()`);
    if (!ok) { console.log(`skip tab ${tab} (not present)`); return; }
    await sleep(450);
    await shot(file);
  };
  await clickTab("diffs", "15-diffs-panel.png");
  await clickTab("terminal", "16-terminal-panel.png");
  await clickTab("board", "17-board-graph.png");
  await clickTab("scheduled", "18-scheduled-tasks.png");
  await clickTab("sketch", "19-sketchpad-annotate.png");
  await clickTab("arcade", "20-arcade-games.png");

  console.log("ALL_GALLERY_SCREENSHOTS_OK");
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  killBrowserSync();
  try { await demo?.close(); } catch { /* ignore */ }
  for (const d of [profile, demoBaseDir]) {
    if (d && fs.existsSync(d)) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
