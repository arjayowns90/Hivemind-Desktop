// Full-window (1440x900) GitHub visual gallery screenshots for Hivemind Desktop v2.5.0+ (13..46).
// 100% SYNTHETIC data in a throwaway Public temp directory, strict DOM privacy scan before every capture.
// Usage: node scripts/v250_gallery_screenshots.mjs [--only-studio | --only-wizard | --only-media] [output-folder] [browser-executable]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDemo } from "./demo_server.mjs";
import { drawMediaArt, mediaDemoOptions, seedMediaDemo } from "./media_demo.mjs";
import * as runners from "../server/runners.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const isWin = process.platform === "win32";
const onlyWizard = process.argv.includes("--only-wizard");
const onlyMedia = process.argv.includes("--only-media");
const onlyStudio = onlyWizard || onlyMedia || process.argv.includes("--only-studio");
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
    { id: "plugin_demo_01", name: "frontend-design", summary: "Production-grade UI/UX design system skills and component review workflows.", release: { version: "1.2.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/claude-plugins-official", path: "plugins/frontend-design", reviewed_commit: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_02", name: "engineering", summary: "Streamline engineering workflows: standups, code reviews, architecture docs, and incident triage.", release: { version: "1.4.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/knowledge-work-plugins", path: "engineering", reviewed_commit: "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_03", name: "feature-dev", summary: "Guided feature development with codebase exploration, architecture planning, and quality review.", release: { version: "1.1.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/claude-plugins-official", path: "plugins/feature-dev", reviewed_commit: "c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_04", name: "design-critique", summary: "Accelerate design workflows: critique, token consistency, accessibility audits, and handoff.", release: { version: "1.3.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/knowledge-work-plugins", path: "design", reviewed_commit: "d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5" } }, checks: { review: { state: "done", by: { type: "anthropic" } } } },
    { id: "plugin_demo_05", name: "Superpowers", summary: "Core skills library: TDD, systematic debugging, verification gates, and collaboration patterns.", release: { version: "7.1.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/superpowers", reviewed_commit: "e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_06", name: "Playwright", summary: "Browser automation, end-to-end UI testing, trace inspection, and visual assertions.", release: { version: "2.3.1" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/playwright-plugin", reviewed_commit: "f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_07", name: "Vercel", summary: "Build, preview, and deploy web apps and AI agents with edge diagnostics and logs.", release: { version: "0.58.3" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/vercel-plugin", reviewed_commit: "1122334455667788990011223344556677889900" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_08", name: "Unreal Engine Skills", summary: "Control Unreal Editor directly via MCP: scene inspection, assets, materials, and build helpers.", release: { version: "1.0.4" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/unreal-engine-skills", reviewed_commit: "2233445566778899001122334455667788990011" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_09", name: "Canva", summary: "Create, edit, resize, and brand-check marketing and UI assets through the Canva MCP server.", release: { version: "1.3.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/canva-skills", reviewed_commit: "3344556677889900112233445566778899001122" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_10", name: "Supabase", summary: "Database schema migrations, SQL debugging, RLS audits, and edge functions.", release: { version: "2.1.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/agent-skills", reviewed_commit: "4455667788990011223344556677889900112233" } }, checks: { review: { state: "done", by: { type: "partner" } } } },
    { id: "plugin_demo_11", name: "Community Draft Helper", summary: "Experimental community skill pack for changelog drafting.", release: { version: "0.2.0" }, surfaces: ["claude_code"], source: { type: "directory", repository: { url: "https://github.com/your-org/community-draft" } }, checks: { review: { state: "none" } } },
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
/** Synthetic concept pictures (drawn on a canvas in the page), handed out by a fake image seat: no real AI is called. */
const conceptArt = {};
const DEMO_PROPOSAL = {
  pillars: [{
    id: "courier", title: "The desert courier", visual: true, hasMotion: true, persists: false, interactive: true,
    hardestCase: "One courier sprinting, dodging and signaling a storm machine in motion",
    recommendedId: "keyframes",
    candidates: [
      { id: "keyframes", title: "Frame-by-Frame Keyframe Sprites", family: "drawn-frames", points: ["Matches illustrated silhouettes cleanly", "Zero joint pinching on sprint & dodge arcs"], needs: ["godot", "localImage"], proofImages: 12, totalImages: 180 },
      { id: "puppet", title: "Cutout Skeleton2D Puppet", family: "skeletal-rig", points: ["Fewer initial drawings"], needs: ["godot"], proofImages: 2, totalImages: 36 },
    ],
    observables: [{ id: "cloak", level: "must", text: "Cloak and limbs move smoothly through sprint and dodge without joint pinching" }],
  }],
  decisions: [{ id: "budget", question: "How should animation art be produced?", hint: "best visual fidelity", options: [{ id: "less", label: "Fewer drawings, stiffer puppet motion", pillarId: "courier", methodId: "puppet" }] }],
  bans: [{ title: "Never build the courier from a cutout bone rig", pillarId: "courier", methodId: "keyframes", literals: ["Skeleton2D"], paths: ["scripts/**"] }],
};
const DEMO_CHALLENGE = {
  flaws: [{ pillarId: "courier", methodId: "puppet", severity: "risk", risk: "Single standing sheet warps on sprint and dodge arcs" }],
  falsePass: { answer: "no", why: "Sprint and dodge contact sheets expose warping immediately." },
};
const artStartRun = ({ provider, cwd = "", prompt = "" }) => {
  const slot = /wiz_stage_/.test(cwd) ? /as (\w+)\.png/.exec(prompt)?.[1] : null;
  if (slot && conceptArt[slot]) fs.writeFileSync(path.join(cwd, `${slot}.png`), conceptArt[slot]);
  let text = "demo output";
  if (/Could this proof pass while the real product is still unacceptable/i.test(prompt)) text = JSON.stringify(DEMO_CHALLENGE);
  else if (/"candidates"|"hardestCase"|method families/i.test(prompt)) text = JSON.stringify(DEMO_PROPOSAL);
  return { runId: `demo_${Date.now().toString(36)}`, pid: null, promise: Promise.resolve({ ok: true, code: 0, text, steps: [], providerId: provider.id }) };
};
const DRAW_ART = `(() => {
  const make = (draw) => { const c = document.createElement("canvas"); c.width = 1280; c.height = 720; draw(c.getContext("2d")); return c.toDataURL("image/png").split(",")[1]; };
  const sky = (x, a, b, d) => { const g = x.createLinearGradient(0, 0, 0, 720); g.addColorStop(0, a); g.addColorStop(.62, b); g.addColorStop(1, d); x.fillStyle = g; x.fillRect(0, 0, 1280, 720); };
  const dunes = (x, tint, top) => { for (let k = 0; k < 4; k++) { x.fillStyle = "rgba(" + tint + "," + (.35 + k * .2) + ")"; x.beginPath(); x.moveTo(0, 720); for (let a = 0; a <= 1280; a += 10) x.lineTo(a, top + k * 62 + Math.sin(a / (110 + k * 40) + k * 2.1) * 42); x.lineTo(1280, 720); x.fill(); } };
  const poly = (x, fill, pts) => { x.fillStyle = fill; x.beginPath(); pts.forEach(([a, b], i) => (i ? x.lineTo(a, b) : x.moveTo(a, b))); x.fill(); };
  const disc = (x, fill, a, b, r) => { x.fillStyle = fill; x.beginPath(); x.arc(a, b, r, 0, 7); x.fill(); };
  const courier = (x, a, b, s, cloak, skin, scarf) => { poly(x, cloak, [[a - 34 * s, b], [a - 16 * s, b - 96 * s], [a + 16 * s, b - 96 * s], [a + 34 * s, b]]); disc(x, skin, a, b - 112 * s, 17 * s); poly(x, cloak, [[a - 22 * s, b - 106 * s], [a, b - 142 * s], [a + 22 * s, b - 106 * s], [a, b - 120 * s]]); poly(x, scarf, [[a - 14 * s, b - 96 * s], [a - 78 * s, b - 84 * s], [a - 70 * s, b - 70 * s], [a + 14 * s, b - 86 * s]]); };
  const machine = (x, a, b, s, body, eye) => { poly(x, body, [[a - 60 * s, b - 40 * s], [a - 44 * s, b - 130 * s], [a + 44 * s, b - 130 * s], [a + 60 * s, b - 40 * s]]); for (const k of [-46, -16, 16, 46]) poly(x, body, [[a + k * s, b - 44 * s], [a + k * 1.5 * s, b], [a + k * 1.5 * s + 9 * s, b], [a + k * s + 14 * s, b - 44 * s]]); disc(x, eye, a, b - 92 * s, 13 * s); };
  return {
    gameplay: make((x) => { sky(x, "#1b1430", "#c4562f", "#f5b942"); disc(x, "#ffd98a", 900, 300, 74); dunes(x, "26,12,28", 400); machine(x, 930, 560, 1.5, "#1d1222", "#ffb347"); courier(x, 470, 640, 1.7, "#2b1a2e", "#e8b48a", "#e0543a"); }),
    characters: make((x) => { x.fillStyle = "#e9dfcc"; x.fillRect(0, 0, 1280, 720); x.fillStyle = "#d6c8ae"; x.fillRect(0, 610, 1280, 110); courier(x, 270, 610, 2.5, "#5a3a4e", "#e2ad84", "#d9553b"); courier(x, 500, 610, 2.5, "#4a2f40", "#d39d76", "#5c6b6e"); machine(x, 760, 610, 1.5, "#5c6b6e", "#e8a33a"); machine(x, 1040, 610, 2.3, "#3c484c", "#d9553b"); }),
    hud_mood: make((x) => { sky(x, "#1a0b12", "#5a1024", "#ff6a3d"); dunes(x, "18,6,12", 470); machine(x, 700, 640, 3.6, "#12070d", "#ffd36b"); courier(x, 300, 680, 1.2, "#2a1220", "#e8b48a", "#f5b942"); const bar = (a, b, w, h, f, c) => { x.fillStyle = "rgba(10,6,10,.78)"; x.fillRect(a, b, w, h); x.fillStyle = c; x.fillRect(a + 4, b + 4, (w - 8) * f, h - 8); }; bar(340, 42, 600, 26, .68, "#d9432f"); bar(48, 636, 300, 22, .8, "#e0543a"); bar(48, 666, 230, 16, .55, "#f5b942"); for (let k = 0; k < 4; k++) { x.fillStyle = "rgba(10,6,10,.78)"; x.fillRect(960 + k * 70, 620, 58, 58); x.strokeStyle = "#f5b942"; x.lineWidth = 2; x.strokeRect(961 + k * 70, 621, 56, 56); disc(x, k ? "#8a5a3c" : "#ffd36b", 989 + k * 70, 649, 14); } }),
  };
})()`;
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
  demo = await startDemo({ port: 0, tmpRoot, claudeVersion: "2.1.400", names: { user: "Demo", projects: ["acme-web-app", "billing-service"] }, serverOptions: { requireAuth: true, mediaOptions: mediaDemoOptions(), runners: { ...runners, startRun: artStartRun } } });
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

  if (!onlyStudio) {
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
  }

  // Stage Tabs: Diffs, Terminal, Board/Studio, Scheduled, Sketch, Arcade
  const clickTab = async (tab, file) => {
    const ok = await evaluate(`(() => { const t = document.querySelector('#tabs .tab[data-tab="${tab}"], [data-stage-tab="${tab}"]'); if (!t) return false; t.click(); return true; })()`);
    if (!ok) { console.log(`skip tab ${tab} (not present)`); return; }
    await sleep(450);
    if (file) await shot(file);
  };
  if (!onlyStudio) {
    await clickTab("diffs", "15-diffs-panel.png");
    await clickTab("terminal", "16-terminal-panel.png");
    await clickTab("scheduled", "18-scheduled-tasks.png");
    await clickTab("sketch", "19-sketchpad-annotate.png");
    await clickTab("arcade", "20-arcade-games.png");
  }

  if (!onlyWizard && !onlyMedia) {
  // ---- NEW v2.6.0+: Hivemind Studio showcase (100% synthetic Game Dev studio + Council run)
  const cfgRes = await apiCall("/api/v2/studio/config", { projectId: demo.projectId, patch: { enabled: true } });
  if (cfgRes?.error) throw new Error(`studio config failed: ${cfgRes.error}`);
  const preRes = await apiCall("/api/v2/studio/apply-preset", { projectId: demo.projectId, presetId: "game_dev", replace: true });
  if (preRes?.error) throw new Error(`apply-preset failed: ${preRes.error}`);
  const studioDb = demo.app.store.studioStore;
  const depts = studioDb.listDepartments(demo.projectId);
  const ownedMap = {
    "Combat & Abilities": ["src/combat"],
    "Character & Movement": ["src/character"],
    "AI & NPCs": ["src/ai"],
    "World Systems": ["src/world"],
    "Items & Progression": ["src/items"],
    "UI & HUD": ["src/ui"],
    "Netcode & Online": ["src/netcode"],
    "Build, Tools & Tests": ["scripts/build"],
  };
  for (const d of depts) {
    const owns = ownedMap[d.name];
    if (owns) studioDb.updateDepartment(d.id, { owns });
  }
  const combat = depts.find((d) => d.name === "Combat & Abilities") || depts[0];
  const uiDept = depts.find((d) => d.name === "UI & HUD") || depts[1];
  const aiDept = depts.find((d) => d.name === "AI & NPCs") || depts[2];
  const nowMs = Date.now();
  if (combat) {
    studioDb.addMemory({ deptId: combat.id, kind: "rule", text: "All hitboxes validate against server tick latency (max 120 ms rewind).", paths: ["src/combat/hitboxes.ts"], pinned: true });
    studioDb.addMemory({ deptId: combat.id, kind: "decision", text: "Combo cancel windows stay data-driven in abilities.json for designer tuning.", paths: ["src/combat/abilities.json"], pinned: true });
  }
  const jobRes = studioDb.createJob({
    projectId: demo.projectId, threadId: demo.threadId, status: "working", workspace: "worktree",
    limits: { maxLaunches: 24, maxMinutes: 120 },
    spent: { launches: 6, startedAt: nowMs - 420_000, waxSeal: { status: "passed", summary: "42/42 checks passed", checkedAt: nowMs - 60_000 } },
  });
  const jobId = jobRes?.job?.id;
  if (jobId && combat) {
    const t1 = studioDb.addTask({ jobId, deptId: combat.id, tier: 3, brief: "Implement stamina-gated parry window and recoil sparks in src/combat/parry.ts", status: "queued" });
    if (t1?.task?.id) studioDb.claimTask(t1.task.id, "w_studio_combat_1");
    studioDb.addTask({ jobId, deptId: combat.id, tier: 3, brief: "Add deterministic damage-table unit tests for weapon poise breaks", status: "queued" });
    studioDb.addTask({ jobId, deptId: combat.id, tier: 3, brief: "Sync stamina bar cost preview with abilities.json", status: "done" });
    demo.app.store.upsertWorker({
      id: "w_studio_combat_1", name: "combat-parry-bee", threadId: demo.threadId, role: "worker",
      providerId: "claude", effort: "medium", deptId: combat.id, studioJobId: jobId,
      task: "Implementing stamina-gated parry window in src/combat/parry.ts", status: "working",
      startedAt: nowMs - 95_000, lastActivity: "Editing src/combat/parry.ts · running combat unit tests",
    });
  }
  if (jobId && uiDept) {
    const t2 = studioDb.addTask({ jobId, deptId: uiDept.id, tier: 3, brief: "Wire radial ability wheel cooldown sweep in src/ui/ability_hud.ts", status: "queued" });
    if (t2?.task?.id) studioDb.claimTask(t2.task.id, "w_studio_ui_1");
    demo.app.store.upsertWorker({
      id: "w_studio_ui_1", name: "hud-wheel-bee", threadId: demo.threadId, role: "worker",
      providerId: "codex", effort: "medium", deptId: uiDept.id, studioJobId: jobId,
      task: "Wiring radial ability wheel cooldown sweep in src/ui/ability_hud.ts", status: "working",
      startedAt: nowMs - 62_000, lastActivity: "Updating src/ui/ability_hud.ts",
    });
  }
  if (jobId && aiDept) {
    studioDb.addTask({ jobId, deptId: aiDept.id, tier: 3, brief: "Add flank-telegraph audio hook before heavy melee wind-up", status: "done" });
  }
  studioDb.saveCouncilRun({
    projectId: demo.projectId, threadId: demo.threadId,
    topic: "Audit Combat & HUD integration before Wax Seal merge",
    status: "done", createdAt: nowMs - 180_000,
    result: {
      headline: "Unanimous 3-0 Approve (183 / 183 weighted) — ready for Wax Seal merge",
      seats: [
        { id: "fable", label: "Fable 5.2", weight: 62 },
        { id: "astra", label: "GPT-6.3 Astra", weight: 62 },
        { id: "neon", label: "Gemini 4 Neon", weight: 59 },
      ],
      tally: {
        unanimous: true, approved: true, tie: false, winner: "APPROVE_MERGE", headcount: "3 - 0",
        weighted: { for: 183, total: 183, pct: 100 }, holdouts: [], abstained: [],
      },
      rounds: [
        { round: 1, outputs: [{ seat: "fable", text: "Parry window and rewind cap are deterministic." }, { seat: "astra", text: "HUD cooldown sweep matches tick cadence." }, { seat: "neon", text: "Zero cross-department ownership leaks." }] },
        { round: 2, outputs: [{ seat: "fable", text: "No blockers after cross-critique." }, { seat: "astra", text: "Agreed; tests cover poise breaks." }, { seat: "neon", text: "Agreed; ready for shared plan sign-off." }] },
        { round: 3, outputs: [{ seat: "fable", text: "APPROVE_MERGE" }, { seat: "astra", text: "APPROVE_MERGE" }, { seat: "neon", text: "APPROVE_MERGE" }] },
      ],
      plan: {
        sections: {
          decision: { status: "agreed", text: "Approve Combat & HUD branch for Wax Seal merge. All 3 seats verified server-authoritative parry timing and clean folder isolation." },
          evidence: { status: "agreed", text: "42/42 automated checks passing; abilities.json schema validated; zero out-of-scope file edits across src/combat and src/ui." },
          roadmap: { status: "agreed", text: "1. Run final Wax Seal verification. 2. Merge integration branch into main. 3. Start next wave for AI & NPCs flank telegraphing." },
          risks: { status: "agreed", text: "Monitor high-latency (>120 ms) parry edge cases during live playtest; rollback available via scoped snapshot." },
        },
      },
    },
  });

  // Reload page cleanly so the Studio summary + active workers are live in state
  await S("Page.navigate", { url: `${demo.url}/?noReveal=1#token=${token}` });
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd", 15000);
  await sleep(300);

  // 31. NEW v2.6: Hivemind Studio — Macro Hive View cutaway floor plan
  await clickTab("board", null);
  await waitFor("!!document.querySelector('[data-studio-bar] [data-studio-sub=\"hive\"]')", 6000);
  await evaluate(`document.querySelector('[data-studio-bar] button[data-studio-sub="hive"]')?.click(); true`);
  await waitFor("document.querySelectorAll('#view-board [data-room]').length >= 8", 6000);
  await sleep(450);
  await shot("31-studio-hive-view.png");

  // 32. NEW v2.6: Hivemind Studio — Micro Department Room (Combat & Abilities with Lead, workers, Pollen Queue, memory)
  await evaluate(`document.querySelector('#view-board [data-room]')?.click(); true`);
  await waitFor("!!document.querySelector('#view-board [data-hs-back]')", 6000);
  await sleep(500);
  await shot("32-studio-department-room.png");

  // 33. NEW v2.6: Hivemind Studio — Studio Setup modal
  await evaluate(`document.querySelector('[data-studio-bar] [data-studio-setup]')?.click(); true`);
  await waitFor("!!document.querySelector('#modalBack:not([hidden]) .modal.hs-setup')", 6000);
  await sleep(500);
  await shot("33-studio-setup.png");

  // 37. NEW v2.8: Studio Setup — the Specialty of a department (UI & HUD), with the Lead it leads to
  await evaluate(`[...document.querySelectorAll('.hs-setup [data-dept-row]')].find((r) => r.textContent.includes("UI & HUD"))?.click(); true`);
  await waitFor(`document.querySelector('.hs-setup [data-dept-field="name"]')?.value === "UI & HUD"`, 6000);
  await evaluate(`document.querySelector('.hs-setup [data-dept-field="specialty"]').closest("label").scrollIntoView({ block: "center" }); true`);
  await sleep(400);
  await shot("37-studio-specialty.png");
  await evaluate(`document.querySelector('#modalBack [data-setup-close], #modalBack [data-x]')?.click(); true`);
  await sleep(250);

  // 34. NEW v2.6: Hivemind Studio — 3-Seat Collaborative Review Council tab
  await evaluate(`document.querySelector('[data-studio-bar] button[data-studio-sub="council"]')?.click(); true`);
  await waitFor("!!document.querySelector('#view-board [data-council-tally]')", 6000);
  await sleep(450);
  await shot("34-studio-council.png");

  // 38. NEW v2.8: Settings › Routing — match models to the work
  await openSettings("routing", "!!document.querySelector('[data-model-matching]')");
  await evaluate(`document.querySelector('[data-model-matching]').scrollIntoView({ block: "start" }); true`);
  await sleep(400);
  await shot("38-model-matching.png");
  await closeSettings();

  // 17. Refreshed Studio › Graph view
  await evaluate(`document.querySelector('[data-studio-bar] button[data-studio-sub="graph"]')?.click(); true`);
  await sleep(500);
  await shot("17-board-graph.png");
  }

  // ---- NEW v2.11.0: Media Studio (made-up short film, flat drawn pictures; the fake ComfyUI and FFmpeg only answer the checks)
  pages: {
  if (!onlyWizard) {
    const call = async (method, p, body) => {
      const r = await fetch(`${demo.url}${p}`, { method, headers: hdr, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`${p}: HTTP ${r.status} ${j.error || ""}`);
      return j;
    };
    const must = async (expr) => { if (!(await waitFor(expr, 15000))) throw new Error(`timeout: ${expr}`); };
    const film = await seedMediaDemo({ call, projectId: demo.projectId, art: await drawMediaArt(evaluate), tmpDir: demo.dataDir });
    await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(demo.threadId)}); location.reload(); true`);
    await sleep(400);
    await must("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd");
    await clickTab("media", null);
    await must(`document.querySelectorAll(".med-card").length === 6`);
    const open = async (view, ready) => {
      await evaluate(`document.querySelector('[data-med-view="${view}"]').click(); true`);
      await must(ready);
      await sleep(900); // a live update from the last step has been drawn by now
      // every player shows the same moment on every run: asked for once, then waited for until the picture is really there
      await must(`(() => { const all = [...document.querySelectorAll(".med-body video")]; for (const v of all) if (!v.dataset.still) { v.dataset.still = "1"; v.preload = "auto"; v.load(); v.currentTime = 0.5; } return all.every((v) => v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - 0.5) < 0.25); })()`);
      await evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
    };
    await open("board", "!!document.querySelector('.med-grid')");
    await shot("42-media-storyboard-v211.png");
    // the sketch is saved once through the real drawing tool, so the guide picture is the real one
    await evaluate(`document.querySelector('[data-med="open-shot"][data-id="${film.shots[0].id}"]').click(); true`);
    await must(`!!document.querySelector('[data-med="sketch"]')`);
    await evaluate(`document.querySelector('[data-med="sketch"]').click(); true`);
    await must(`document.querySelector(".med-frame")?.naturalWidth === 1280 && !!document.querySelector(".med-stage .sp-draw")`);
    await evaluate(`document.querySelector('[data-med="sketch-save"]').click(); true`);
    await must(`!document.querySelector(".med-stage .sp-draw") && document.querySelector(".med-frame")?.complete`);
    await open("shot", `/slow push in/.test(document.querySelector(".med-prompt")?.textContent || "")`);
    await shot("43-media-shot-v211.png");
    await open("bible", "!!document.querySelector('.med-colors')");
    await shot("44-media-bible-v211.png");
    await open("reel", "!!document.querySelector('.med-renders')");
    await shot("45-media-reel-v211.png");
    await open("connections", "!!document.querySelector('.med-conns')");
    await shot("46-media-connections-v211.png");
    await clickTab("chat", null);
  }
  if (onlyMedia) break pages;

  // ---- NEW v2.7.0: ✨ Guided Project Creator (synthetic game idea, drawn pictures, project in the throwaway folder)
  for (const [k, v] of Object.entries(await evaluate(DRAW_ART))) conceptArt[k] = Buffer.from(v, "base64");
  demo.app.store.setPriority({ id: "gemini", prio: "normal" });
  const press = async (sel) => { if (!(await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e?.click(); return !!e; })()`))) throw new Error(`nothing to click: ${sel}`); };
  const fill = (name, v) => evaluate(`(() => { const e = document.querySelector('.pw [data-text="${name}"]'); e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const need = async (expr) => { if (!(await waitFor(expr, 20000))) throw new Error(`timeout: ${expr}`); };
  await press("#openWizard"); await need(`document.querySelectorAll(".pw-type").length === 4`);
  await press('.pw [data-type="game_dev"]'); await press(".pw [data-next]");
  await fill("name", "Emberfall Courier"); await fill("parentDir", path.join(demoBaseDir, "projects"));
  await fill("pitch", "A lone courier crosses a storm-torn desert, bargaining with old machines to bring the rain back.");
  for (const [f, o] of [["genre", 0], ["artStyle", 5], ["camera", 0], ["engine", 0], ["scale", 2], ["players", 0]]) await press(`.pw [data-chip="${f}"][data-opt="${o}"]`);
  await press(".pw [data-next]"); await need(`!!document.querySelector(".pw [data-gen-all]")`);
  await press(".pw [data-gen-all]"); await need(`document.querySelectorAll(".pw-pic img").length === 3`);
  await press('.pw [data-approve="gameplay"]'); await press('.pw [data-approve="characters"]');
  await shot("35-guided-creator-concept-art.png");
  await press('.pw [data-approve="hud_mood"]'); await press(".pw [data-next]");
  await need(`!!document.querySelector(".pw [data-mt-decided]")`);
  await press(".pw [data-mt-decided]");
  await need(`!!document.querySelector(".pw [data-mt-approve]")`);
  await sleep(300);
  await shot("39-method-step-v29.png");
  await press(".pw [data-mt-approve]");
  await need(`document.querySelector('.pw-steps [aria-current]')?.dataset.step === "build"`);
  await press(".pw-foot [data-next]");
  await need(`!!document.querySelector(".pw [data-launch]")`);
  await shot("36-guided-creator-launch.png");

  // ---- NEW v2.9.0: Wave 0 Proof Gate & Pivot Card right inside Chat (synthetic plateau on Emberfall Courier)
  const emberProj = demo.app.store.state.projects.find((p) => p.name === "Emberfall Courier");
  if (emberProj) {
    const rev = demo.app.store.methodStore.activeRevision(emberProj.id);
    if (rev) {
      const pid = emberProj.id;
      const { sha256 } = await import("../server/image_metrics.mjs");
      const evDir = path.join(demo.dataDir, "proof-captures", pid, "cap_demo_v29");
      fs.mkdirSync(evDir, { recursive: true });
      const frames = [];
      for (const [idx, key] of [[1, "gameplay"], [2, "characters"], [3, "hud_mood"]]) {
        const fname = `frame_${idx}.png`;
        const buf = conceptArt[key];
        fs.writeFileSync(path.join(evDir, fname), buf);
        frames.push({ file: fname, hash: sha256(buf), bytes: buf.length, width: 1280, height: 720 });
      }
      const capHash = sha256(Buffer.from(frames.map((f) => f.hash).join("\n")));
      const rec = demo.app.store.methodStore;
      rec.addEvidence({
        projectId: pid, revision: rev.revision, pillarId: "courier", captureHash: capHash, recipeHash: "demo_recipe",
        integrationHash: "demo_head", grade: "captured",
        payload: { kind: "capture", captureId: "cap_demo_v29", rung: 1, width: 1280, height: 720, frames },
      });
      rec.countFix(pid, "courier", "cloak", rev.revision, "IMPLEMENTATION_FIX");
      rec.countFix(pid, "courier", "cloak", rev.revision, "METHOD_FAILURE_PIVOT");
      rec.setGate({
        projectId: pid, pillarId: "courier", revision: rev.revision, state: "locked", verdict: "METHOD_FAILURE_PIVOT",
        details: { basis: "plateau", message: "Two focused fixes did not improve cloak and sprint arc motion.", captureHash: capHash },
      });
      const emberThread = demo.app.store.state.threads.find((t) => t.projectId === pid) || null;
      const emberJob = demo.app.store.studioStore.createJob({
        projectId: pid, threadId: "", status: "ready", workspace: "worktree",
        limits: { maxLaunches: 12, maxMinutes: 60 },
        spent: {
          launches: 4, startedAt: Date.now() - 240_000,
          waxSeal: { status: "passed", summary: "48/48 checks passed", checkedAt: Date.now() - 30_000 },
          proofSeal: { status: "failed", verdict: "METHOD_FAILURE_PIVOT", summary: "Wave 0 proof needs a method pivot", checkedAt: Date.now() - 15_000 },
        },
      });
      if (emberJob?.job?.id && emberThread) {
        demo.app.store.addMessage(emberThread.id, { role: "assistant", text: "Wave 0 systems tests passed (48/48), but the courier's sprint arc failed visual proof after two focused fixes. Scaling is paused — review the captured frames below and choose how to proceed.", meta: { model: "Claude Opus 5.6 High" } });
      }
      // Now click Open Project & Launch Studio so the UI loads Emberfall Courier's thread + pivot card fresh!
      await press('.pw [data-launch="open"]');
      await need(`!document.querySelector(".pw") && /Emberfall Courier is ready/.test(document.querySelector("#chatList")?.innerText || "")`);
      await evaluate(`document.querySelector('[data-tab="chat"]')?.click(); true`);
      await apiCall("/api/v2/studio/config", { projectId: pid, patch: { enabled: true } });
      await need(`!!document.querySelector(".pv-card")`);
      await evaluate(`document.querySelector(".pv-card")?.scrollIntoView({ block: "center" }); true`);
      await sleep(450);
      await shot("40-proof-gate-pivot-v29.png");

      // ---- NEW v2.10.0: 1-click action cards in Chat. Real cards of the real registry; the clicks go through the real route.
      // A Studio project has a chat per department: the cards belong in the one that is open on screen.
      const openId = await evaluate(`localStorage.getItem("hmd_thread")`);
      const { appActions, store } = demo.app;
      const chat = store.state.threads.find((t) => t.id === openId && t.projectId === pid);
      if (!chat) throw new Error("the open chat is not the Emberfall chat");
      const used = { launches: 12, newAssets: ["idle.png", "run.png", "dodge.png", "signal.png"] };
      rec.setGate({
        projectId: pid, pillarId: "courier", revision: rev.revision, state: "locked", verdict: "UNVERIFIED",
        details: { basis: "budget", message: "The proof launch limit is used up.", captureHash: capHash, proof: used },
      });
      store.updateSettings({ spellCheck: true });
      const say = (role, text, meta = {}) => store.addMessage(chat.id, { role, text, meta });
      const queen = { model: "Claude Opus 5.6 High" };
      say("user", "Turn off spellcheck, please.");
      say("queen", "Here is the switch. It changes when you click Apply.", queen);
      appActions.offer(chat.id, [{ action: "spell_check", value: "off" }]);
      await need(`!!document.querySelector('.aac-card [data-aac="apply"]')`);
      await press('.aac-card [data-aac="apply"]');
      await need(`!!document.querySelector('.aac-line [data-aac="undo"]')`);
      say("user", "The courier proof ran out of launches. Can you raise the limit?");
      say("queen", "All 12 launches are used. This raises the limit of the courier proof and keeps everything already approved.", queen);
      appActions.offer(chat.id, [{ action: "proof_budget", target: "courier", value: { launches: 24, art_files: 24 } }]);
      await need(`!!document.querySelector('.aac-card [data-aac="apply"]')`);
      await evaluate(`document.querySelector("[data-pv-dismiss]")?.click(); true`); // room for the cards
      await need(`!document.querySelector(".pv-card")`);
      await evaluate(`(() => { const c = document.querySelector("#chatScroll"); c.scrollTop += document.querySelector(".aac-card").getBoundingClientRect().bottom - c.getBoundingClientRect().bottom + 90; return true; })()`);
      await sleep(450);
      await shot("41-app-action-card-v210.png");
    }
  }

  }
  console.log("ALL_GALLERY_SCREENSHOTS_OK");
} finally {
  try { ws?.close(); } catch { /* ignore */ }
  killBrowserSync();
  try { await demo?.close(); } catch { /* ignore */ }
  for (const d of [profile, demoBaseDir]) {
    if (d && fs.existsSync(d)) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
