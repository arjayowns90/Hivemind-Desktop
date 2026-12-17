// GitHub showcase screenshots (docs/screenshots/*.png, every one a FULL 1440x900 app window): boots the demo server
// against 100 % SYNTHETIC data and drives headless Chrome / Edge (--headless=new) over the DevTools protocol (zero
// dependencies). One browser at a time; every wait is on a real condition (element / state present, fonts loaded, two
// animation frames), and CSS animations are frozen at a fixed time before each capture so pan / zoom frames repeat.
//   01-main-workspace.png         Minimalist Gen 1 workspace: Queen Bee chat with a worker bubble, the docked question card,
//                                 Live Usage, Model Controls, Protocol & Wave and the Bees panel with live status lines
//   02-minimal-usage-narrow.png   Live Usage Minimal + instant hover tooltip, narrow right rail (icon-only collapse)
//   03-horizontal-dock-custom.png custom profile with wide + short edge docks (horizontal strip mode), hex grid + accent divider
//   04-extensions-bridges.png     Settings › Extensions: synthetic skills / rules / masked MCP / theme plugin / bridge preview
//   05-chat-import-modal.png      ↓ Import modal with synthetic Claude Code / Codex / Antigravity chats
//   06-visual-customizer.png      Settings › Appearance: the 4 UI style presets with the Claude Code preset applied live
//   07-zone-backgrounds.png       v1.3.9-v1.3.10 whole-zone backgrounds: distinct synthetic images on the Left Sidebar, Right
//                                 Sidebar and Main Chat zones (sidebar Pan & Zoom animation frozen at one frame)
//   08-plan-and-browser.png       dockable Plan (planned.md) checklist next to the Built-in Browser panel
//   09-background-settings.png    Options › Backgrounds › Global page (Image animation + Pan speed), zone pages in the nav
//   10-bees-live-status.png       Right Sidebar Bees panel: running bee cards with their live single-line status
//   11-first-time-setup.png       v1.3.18 First-Time Setup (Split-Screen Welcome) re-opened from Options: detected demo CLIs
//                                 and the live Use Smart Default card (Queen / Worker preview). 01-10 never show it.
//   12-browser-import-passwords.png v1.3.16 Options › Browser Import & Passwords: synthetic detected browser profiles and
//                                 a synthetic encrypted password vault (masked, one duplicate-conflict tag)
//
// PRIVACY: the server's homeDir is a synthetic folder seeded below (never the real ~/.claude, ~/.codex or ~/.gemini), the
// throwaway data folder lives in the Windows *Public* profile (so no visible path contains a personal user folder or the
// repository location), and before EVERY screenshot the full DOM is scanned for this machine's user / git identity, home
// folder, repo path and personal-path patterns. Any hit, console error, page error or failed check -> exit code 1.
// Usage: node scripts/v12_docs_screenshots.mjs [output-folder] [browser-executable]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDemo } from "./demo_server.mjs";
import { builtinTree, tabsNode, splitNode } from "../web/flex_tree.js";
import { seedRichCodexChat, RICH_CODEX_TITLE } from "./rich_chat_fixture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HARD_TIMEOUT_MS = 300_000;
const SHOTS = 12;
const isWin = process.platform === "win32";
const argv = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const VW = 1440; const VH = 900;
const outDir = path.resolve(argv[0] || path.join(ROOT, "docs", "screenshots"));
const CANDIDATES = [
  argv[1], process.env.CHROME_PATH,
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
  path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
  path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  "/usr/bin/google-chrome", "/usr/bin/chromium",
].filter(Boolean);
const browserPath = CANDIDATES.find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
if (!browserPath) { console.error("No Chrome / Edge found (pass the executable path as the 2nd argument)."); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const errors = []; const results = []; const notes = [];
let demo = null; let browser = null; let ws = null; let profile = null; let cleaned = null; let demoDataDir = null; let demoBaseDir = null;

// ---------------------------------------------------------------- privacy guard (mirrors tests/milestone1 "privacy")
const GENERIC_ACCOUNTS = new Set(["user", "users", "admin", "administrator", "root", "runner", "runneradmin", "test", "tester", "dev", "developer", "node", "build", "builder", "owner", "default", "guest", "public", "home", "desktop", "vagrant", "ubuntu", "docker", "app", "hivemind", "your", "name", "demo"]);
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function privacyRules() {
  const terms = new Set();
  const add = (v) => { const t = String(v || "").trim().toLowerCase(); if (t.length >= 3 && !GENERIC_ACCOUNTS.has(t) && !/\s/.test(t)) terms.add(t); };
  try { add(os.userInfo().username); } catch { /* no user info */ }
  add(path.basename(os.homedir()));
  const git = (k) => { try { return execFileSync("git", ["config", "--get", k], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, windowsHide: true }).trim(); } catch { return ""; } };
  const name = git("user.name"); add(name); name.split(/[\s._-]+/).forEach(add);
  add(git("user.email").split("@")[0]);
  for (const t of String(process.env.HIVEMIND_PRIVACY_TERMS || "").split(",")) add(t);
  const rules = [
    { why: "user-profile path", re: /[A-Za-z]:[\\/]+Users[\\/]+(?!Public\b|Default\b|<|%|\$)[A-Za-z0-9]/i },
    { why: "macOS / Linux home path", re: /\/(?:Users|home)\/(?!Shared\b|Public\b|user\b|<|\$)[A-Za-z0-9]/ }, // Public = Windows' shared profile
    { why: "path on a private (non-system) drive", re: /\b[D-Z]:[\\/]+[A-Za-z0-9]/ },
  ];
  for (const t of terms) rules.push({ why: `identity term #${rules.length}`, re: t.length >= 5 ? new RegExp(reEsc(t), "i") : new RegExp(`\\b${reEsc(t)}\\b`, "i") });
  for (const p of [os.homedir(), ROOT]) for (const v of [p, p.replace(/\\/g, "/")]) if (v.length >= 4) rules.push({ why: "home / repo path", re: new RegExp(reEsc(v), "i") });
  return rules;
}
const PRIVACY = privacyRules();
const leaks = (text) => PRIVACY.filter((r) => r.re.test(text)).map((r) => r.why);

// ---------------------------------------------------------------- process hygiene (same as v11_screenshots)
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
    for (const dir of [profile, demoBaseDir]) for (let i = 0; i < 10 && dir && fs.existsSync(dir); i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(200); } }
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

// ---------------------------------------------------------------- synthetic fixtures
const PROJECTS = ["acme-web-app", "billing-service", "design-system"];
const DEMO_CWD = { web: "C:\\dev\\acme-web-app", api: "C:\\dev\\acme-api", docs: "C:\\dev\\acme-docs" };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
const skill = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`;

function seedFixtures({ homeDir, dataDir, projectDir }) {
  // Skills: one per discovery root (Claude Code user, Antigravity user, project).
  write(path.join(homeDir, ".claude", "skills", "code-review", "SKILL.md"), skill("code-review", "Review a diff for correctness, security and readability; returns a scored checklist.", "1. Read the diff.\n2. Flag correctness, security and readability issues.\n3. Score 1-10."));
  write(path.join(homeDir, ".gemini", "config", "skills", "test-writer", "SKILL.md"), skill("test-writer", "Write focused unit tests for the changed functions, matching the project's test style.", "Write small, deterministic tests. Never hit the network."));
  write(path.join(projectDir, ".claude", "skills", "docs-polish", "SKILL.md"), skill("docs-polish", "Tighten README / guide wording, fix headings and add missing examples.", "Keep the author's voice. Prefer short sentences."));
  // Rules: user CLAUDE.md + project AGENTS.md (the bridge preview then offers the matching CLAUDE.md for the project).
  write(path.join(homeDir, ".claude", "CLAUDE.md"), "# Personal coding rules (demo)\n\n- Prefer small, reviewable commits.\n- Run the tests before handing work back.\n");
  write(path.join(projectDir, "AGENTS.md"), "# acme-web-app agent rules (demo)\n\n- TypeScript strict mode.\n- Every API change needs a migration note.\n");
  // MCP servers: Antigravity + Codex configs (secret values are fake and always masked by the server).
  write(path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"), JSON.stringify({ mcpServers: {
    "github-mcp": { command: "npx", args: ["-y", "demo-github-mcp"], env: { API_TOKEN: "demo-not-a-real-token", LOG_LEVEL: "info" } },
  } }, null, 2));
  write(path.join(homeDir, ".codex", "config.toml"), [
    "[mcp_servers.postgres-readonly]", 'command = "npx"', 'args = ["-y", "demo-postgres-mcp", "--read-only"]', "",
    "[mcp_servers.postgres-readonly.env]", 'API_TOKEN = "demo-not-a-real-token"', 'PGHOST = "127.0.0.1"', "",
  ].join("\n"));
  // A sample UI theme plugin folder (installed through the real install API below).
  const plugin = path.join(dataDir, "fixtures", "graphite-glow");
  write(path.join(plugin, "hivemind-plugin.json"), JSON.stringify({ id: "graphite-glow", name: "Graphite Glow Theme", version: "1.0.0", author: "Hivemind Desktop Contributors", description: "Sample UI theme plugin: a soft accent glow on focused inputs.", cssFile: "theme.css" }, null, 2));
  write(path.join(plugin, "theme.css"), "/* Graphite Glow (sample plugin) */\ninput:focus-visible, textarea:focus-visible { box-shadow: 0 0 0 2px rgba(138, 180, 248, 0.35); }\n");

  // Importable CLI chats (synthetic transcripts in each CLI's own on-disk format).
  const now = Date.now(); const iso = (minAgo) => new Date(now - minAgo * 60_000).toISOString();
  const day = new Date(now); const ymd = [String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0")];
  const claude = (id, cwd, minAgo, turns) => write(path.join(homeDir, ".claude", "projects", "C--dev-acme", `${id}.jsonl`), jsonl(turns.map(([role, text], i) => ({
    type: role, sessionId: id, cwd, timestamp: iso(minAgo - i), message: { role, content: role === "user" ? text : [{ type: "text", text }] },
  }))));
  const codex = (id, cwd, minAgo, turns) => write(path.join(homeDir, ".codex", "sessions", ...ymd, `rollout-${ymd.join("-")}T09-00-00-${id}.jsonl`), jsonl([
    { type: "session_meta", timestamp: iso(minAgo + 1), payload: { id, cwd } },
    ...turns.map(([role, text], i) => ({ type: "response_item", timestamp: iso(minAgo - i), payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] } })),
  ]));
  const agy = (id, cwd, minAgo, turns) => write(path.join(homeDir, ".gemini", "antigravity", "brain", id, ".system_generated", "logs", "transcript.jsonl"), jsonl(turns.map(([role, text], i) => ({
    role: role === "user" ? "user" : "model", content: text, cwd, timestamp: iso(minAgo - i),
  }))));
  const ids = { checkout: "6f1c2a90-1b2c-4d3e-8f40-5a6b7c8d9e01", flaky: "7a2d3b81-2c3d-4e4f-9a51-6b7c8d9e0f12", rate: "8b3e4c72-3d4e-4f50-8b62-7c8d9e0f1a23", openapi: "9c4f5d63-4e5f-4a61-9c73-8d9e0f1a2b34", guide: "ad5a6e54-5f6a-4b72-8d84-9e0f1a2b3c45", a11y: "be6b7f45-6a7b-4c83-9e95-0f1a2b3c4d56" };
  claude(ids.checkout, DEMO_CWD.web, 38, [["user", "Refactor checkout state machine into explicit states with typed transitions"], ["assistant", "Plan: model Cart → Shipping → Payment → Review → Confirmed as a discriminated union, then move side effects into transition handlers."], ["user", "Keep the public hook API unchanged."], ["assistant", "Done — useCheckout() still returns the same shape; 14 tests updated."]]);
  claude(ids.flaky, DEMO_CWD.web, 260, [["user", "Fix the flaky cart totals test"], ["assistant", "The test depended on locale-specific rounding; pinned the formatter and added a regression case."]]);
  codex(ids.rate, DEMO_CWD.api, 95, [["user", "Add rate-limit middleware to the public API"], ["assistant", "Added a sliding-window limiter (100 req / min per key) with Retry-After headers and tests."], ["user", "Exempt the health check."], ["assistant", "Exempted GET /health and documented the limits."]]);
  codex(ids.openapi, DEMO_CWD.api, 1500, [["user", "Generate OpenAPI client types for the orders endpoints"], ["assistant", "Generated typed clients for 6 endpoints and wired them into the SDK build."]]);
  agy(ids.guide, DEMO_CWD.docs, 170, [["user", "Draft API migration guide from v1 to v2"], ["assistant", "Drafted the guide: breaking changes, a side-by-side request table and a step-by-step upgrade checklist."], ["user", "Add a section on pagination."], ["assistant", "Added cursor-pagination examples for every list endpoint."]]);
  agy(ids.a11y, DEMO_CWD.web, 2900, [["user", "Audit accessibility of the checkout form"], ["assistant", "Found 5 issues (labels, focus order, contrast); fixes are in a draft patch."]]);
  return { pluginDir: plugin, ids };
}

// ---------------------------------------------------------------- layouts (built with the same pure helpers as the app)
const T = tabsNode; const row = (c, s) => splitNode("row", c, s); const col = (c, s) => splitNode("col", c, s);
const stage = (panels, cmdPct = 8) => col([T(["commands"]), T(panels)], [cmdPct, 100 - cmdPct]);
const EDGE_PROFILE = "Edge Strips";
// System Metrics + Live Usage as horizontal strips on top, Protocol & Wave strip at the bottom, Threads as a left column.
const edgeTree = () => col([
  row([T(["metrics"]), T(["charts"])], [42, 58]),
  row([T(["threads"]), stage(["chat", "plan", "diffs", "terminal", "browser", "board", "arcade", "scheduled"], 12), T(["bees", "models"])], [17, 50, 33]),
  row([T(["protocol"])], [100]),
], [21, 65, 14]);
// v1.2.24: side-by-side Plan (planned.md) + Built-in Browser showcase layout (clean, uncramped)
const planBrowserTree = () => row([
  col([T(["threads"])], [100]),
  col([T(["plan"]), T(["chat", "diffs", "terminal", "board", "arcade", "scheduled"])], [56, 44]),
  col([T(["browser"]), T(["protocol"])], [78, 22]),
], [16, 43, 41]);
// v1.2.2: right rail split for 01 so the LIVE 5-HOUR chart is fully visible above Model Controls / Protocol / Bees
// (Model Controls shares the Live Usage pane as a tab, so at 900 px every right-sidebar panel fits at normal density)
// v1.3.12 Concept 2 modules (28 px heads + inner padding) cost the right column height: Protocol keeps just enough for its
// compact row, Bees gets the rest so both running cards keep their live status line at normal density
const mainTree = () => { const t = builtinTree("Minimalist Gen 1"); t.children[2] = col([T(["charts", "models"]), T(["protocol"]), T(["bees"])], [35.3, 15.9, 48.8]); return t; };
// v1.3.10 Bees showcase: the right sidebar gives most of its height to Bees so every running card shows its live line
const beesTree = () => { const t = builtinTree("Minimalist Gen 1"); t.children[2] = col([T(["charts", "models", "protocol"]), T(["bees"])], [33, 67]); return t; };
// every element of a pane's content fits inside the pane (nothing cropped at the bottom / right)
const PANE_FITS = (panel, sel, { right = true } = {}) => `(() => { const p = document.querySelector('.dock-pane[data-active=${panel}] .dock-body'); const b = p.getBoundingClientRect();
  const els = [...p.querySelectorAll(${JSON.stringify(sel)})].filter((e) => e.getBoundingClientRect().height > 0);
  const out = els.filter((e) => { const r = e.getBoundingClientRect(); return r.bottom > b.bottom + 0.5 || (${right} && r.right > b.right + 0.5); }).map((e) => (e.textContent || e.id || e.className).trim().replace(/\\s+/g, " ").slice(0, 24) + " +" + Math.round(e.getBoundingClientRect().bottom - b.bottom) + "px");
  return { n: els.length, out, bottom: Math.round(b.bottom) }; })()`;
// narrow right rail (< 360 px -> icon-only collapse); Bees kept tall enough to stay a vertical list
const narrowTree = () => { const t = builtinTree("Minimalist Gen 1"); t.sizes = [15, 61, 24]; t.children[2].sizes = [30, 22, 14, 34]; return t; };
// Commands strip: groups never overlap and the single row fits its pane (no clipped pills)
const STRIP_FITS = `(() => { const s = document.querySelector('#cmdStrip'); const g = [...s.querySelectorAll('.cmd-group')];
  const overlap = g.some((x, i) => (i && x.getBoundingClientRect().left < g[i - 1].getBoundingClientRect().right - 0.5) || x.scrollWidth > x.clientWidth + 1);
  return { overlap, fits: s.scrollWidth <= s.clientWidth + 1 && s.scrollHeight <= s.closest('.dock-body').clientHeight + 1, w: s.clientWidth }; })()`;
// fonts loaded + two animation frames painted (layout / content-visibility settled) before measuring or capturing
const SETTLE = "document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))";
// freeze every running animation (incl. ::before / ::after background pans) at one fixed time -> repeatable frames
const FREEZE = (ms) => `(() => { let n = 0; for (const a of document.getAnimations()) { try { a.pause(); a.currentTime = ${ms}; n++; } catch { /* ignore */ } } return n; })()`;
// 100 % synthetic background art painted on a canvas in the page (seeded, no external files): returns a JPEG data URL
const ART = (kind, seed) => `(() => {
  let s = ${seed} >>> 0; const rnd = () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const W = 1400, H = 1000; const c = document.createElement('canvas'); c.width = W; c.height = H; const g = c.getContext('2d');
  const sky = (stops) => { const l = g.createLinearGradient(0, 0, 0, H); stops.forEach(([o, col]) => l.addColorStop(o, col)); g.fillStyle = l; g.fillRect(0, 0, W, H); };
  const glow = (x, y, r, col) => { const q = g.createRadialGradient(x, y, 0, x, y, r); q.addColorStop(0, col); q.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = q; g.fillRect(0, 0, W, H); };
  // one mountain ridge: smoothed value noise summed over octaves (64 -> 2 samples per segment)
  const ridge = (base, amp, rough, col) => { const v = new Array(W / 4 + 1).fill(0); let a = amp;
    for (let st = 64; st >= 2; st = st / 2) { const r = Array.from({ length: Math.ceil(v.length / st) + 2 }, () => rnd() * 2 - 1);
      for (let i = 0; i < v.length; i++) { const f = i / st; const j = Math.floor(f); const t = f - j; const sm = t * t * (3 - 2 * t); v[i] += a * (r[j] * (1 - sm) + r[j + 1] * sm); } a *= rough; }
    g.beginPath(); g.moveTo(0, H); v.forEach((y, i) => g.lineTo(i * 4, base + y)); g.lineTo(W, H); g.closePath(); g.fillStyle = col; g.fill(); };
  if (${JSON.stringify(kind)} === 'mountains') {
    sky([[0, '#08142b'], [0.45, '#1d3d66'], [0.72, '#6f6f9a'], [0.86, '#e0977a'], [1, '#f2b98a']]);
    glow(W * 0.62, H * 0.74, 360, 'rgba(255,196,140,0.55)');
    for (let i = 0; i < 140; i++) { g.fillStyle = 'rgba(255,255,255,' + (0.25 + rnd() * 0.6).toFixed(2) + ')'; g.fillRect(rnd() * W, rnd() * H * 0.45, 1.6, 1.6); }
    ridge(H * 0.66, 110, 0.55, '#5d6b92'); ridge(H * 0.72, 120, 0.55, '#3e4c72'); ridge(H * 0.8, 120, 0.5, '#28345a'); ridge(H * 0.88, 90, 0.5, '#161f3b'); ridge(H * 0.95, 60, 0.45, '#0b1226');
  } else if (${JSON.stringify(kind)} === 'dunes') {
    sky([[0, '#1b0f2e'], [0.4, '#5a2448'], [0.66, '#c2504a'], [0.82, '#f29a52'], [1, '#ffd08a']]);
    glow(W * 0.4, H * 0.7, 300, 'rgba(255,214,150,0.75)');
    g.fillStyle = 'rgba(255,233,190,0.95)'; g.beginPath(); g.arc(W * 0.4, H * 0.7, 70, 0, Math.PI * 2); g.fill();
    const dune = (base, amp, freq, ph, col) => { g.beginPath(); g.moveTo(0, H); for (let x = 0; x <= W; x += 6) g.lineTo(x, base + amp * Math.sin(x * freq + ph) + amp * 0.45 * Math.sin(x * freq * 2.3 + ph * 1.7)); g.lineTo(W, H); g.closePath(); g.fillStyle = col; g.fill(); };
    dune(H * 0.74, 26, 0.004, 1.2, '#b4563d'); dune(H * 0.8, 34, 0.003, 2.4, '#8a3b33'); dune(H * 0.87, 30, 0.005, 0.4, '#5e2730'); dune(H * 0.94, 24, 0.004, 3.1, '#351726');
  } else { // aurora over a dark ridge
    sky([[0, '#020a14'], [0.5, '#06202c'], [0.75, '#0c3b44'], [1, '#071a22']]);
    for (let i = 0; i < 260; i++) { g.fillStyle = 'rgba(220,240,255,' + (0.2 + rnd() * 0.55).toFixed(2) + ')'; const z = rnd() < 0.08 ? 2.2 : 1.3; g.fillRect(rnd() * W, rnd() * H * 0.7, z, z); }
    g.globalCompositeOperation = 'lighter';
    for (let band = 0; band < 3; band++) { const y0 = H * (0.3 + band * 0.09), amp = 60 + band * 22, f = 0.0035 + band * 0.0012, ph = rnd() * 6;
      for (let x = 0; x < W; x += 3) { const y = y0 + amp * Math.sin(x * f + ph) + 18 * Math.sin(x * f * 3.1 + ph); const h = 170 + 70 * Math.sin(x * 0.009 + band * 2);
        const lg = g.createLinearGradient(0, y - h, 0, y); lg.addColorStop(0, 'rgba(70,255,180,0)'); lg.addColorStop(0.8, 'rgba(70,255,180,0.09)'); lg.addColorStop(1, 'rgba(160,255,215,0.2)'); g.fillStyle = lg; g.fillRect(x, y - h, 3, h); } }
    g.globalCompositeOperation = 'source-over';
    ridge(H * 0.74, 80, 0.5, '#0a1a22'); ridge(H * 0.84, 60, 0.5, '#03090d');
  }
  return c.toDataURL('image/jpeg', 0.9);
})()`;

try {
  const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
  demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: PROJECTS }, serverOptions: { requireAuth: true } });
  demoDataDir = demo.dataDir; demoBaseDir = path.dirname(demo.dataDir);
  const token = demo.app.accessToken;
  const check = (ok, what) => { if (ok) notes.push(`ok   ${what}`); else errors.push(`check failed: ${what}`); };
  // demo_server keeps homeDir NEXT TO the data folder (both inside the throwaway hmd-demo-* base folder)
  check(path.resolve(demo.homeDir).startsWith(path.resolve(demoBaseDir) + path.sep) && path.basename(demoBaseDir).startsWith("hmd-demo-") && path.resolve(demo.homeDir) !== path.resolve(os.homedir()), "server homeDir is a synthetic folder inside the throwaway demo folder");
  check(leaks(demo.dataDir).length === 0, "throwaway data folder path contains no personal identifier");
  const fx = seedFixtures(demo);
  const rich = seedRichCodexChat(demo.homeDir, { cwd: DEMO_CWD.web }); // v1.2.7 rich Codex chat (pasted screenshot + chart + 3 new files)
  const hdr = { "content-type": "application/json", "x-hivemind-token": token };
  const apiCall = async (p, body, method = body ? "POST" : "GET") => {
    const r = await fetch(`${demo.url}${p}`, { method, headers: hdr, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${j.error || ""}`);
    return j;
  };

  // richer synthetic conversation in the Queen Bee thread (+ v1.2.24 clickable choice card)
  const { store } = demo.app;
  store.addMessage(demo.threadId, { role: "user", text: "/a /high Add a sliding-window rate limit to /v1/login [context: src/middleware/]" });
  store.addMessage(demo.threadId, { role: "queen", text: "- Routed to Astra (Codex) at high effort — limiter + tests in src/middleware/\n- worker-auth-sync keeps the session fix; I'll review both diffs before ticking Wave 4\n- Pick how you want the rate-limit rollout configured:", meta: { providerId: "fable" } });
  store.addMessage(demo.threadId, {
    role: "system",
    text: "How should we roll out the /v1/login rate limiter?",
    meta: {
      questions: {
        id: "qc_demo_01",
        status: "pending",
        items: [{
          question: "How should we roll out the /v1/login rate limiter?",
          multiSelect: false,
          options: [
            "(Recommended) 100 req/min per IP + Retry-After header",
            "Log-only dry run first, enforce after 24h",
            "Strict 30 req/min with per-account lockout",
          ],
        }],
        answers: null,
      },
    },
  });

  // extensions: theme plugin through the real install API + one custom (HMD-managed) MCP server
  await apiCall("/api/extensions/plugins/install", { source: "local", path: fx.pluginDir });
  await apiCall("/api/extensions/mcp", { action: "upsert", name: "docs-search", url: "http://127.0.0.1:8765/mcp", env: { API_TOKEN: "demo-not-a-real-token" } });
  const ext = await apiCall("/api/extensions");
  check(ext.skills?.length === 3 && ext.rules?.length === 2 && ext.mcpServers?.length === 3 && ext.plugins?.length === 1, `synthetic extensions: ${ext.skills?.length} skills · ${ext.rules?.length} rules · ${ext.mcpServers?.length} MCP · ${ext.plugins?.length} plugin`);
  check(!JSON.stringify(ext).includes("demo-not-a-real-token"), "MCP secret values never leave the server (masked ••••)");
  const chats = await apiCall("/api/import/chats");
  check(chats.chats?.length === 7 && new Set(chats.chats.map((c) => c.source)).size === 3, `synthetic importable chats: ${chats.chats?.length} from ${[...new Set((chats.chats || []).map((c) => c.sourceLabel))].join(", ")}`);
  const richImp = await apiCall("/api/import/chats", { items: [{ source: "codex", id: rich.SID }] });
  const richId = richImp.imported?.[0]?.id;
  check(Boolean(richId) && store.state.messages[richId]?.[1]?.meta?.visualizations?.length === 1, `rich Codex chat "${RICH_CODEX_TITLE}" imported with 1 inline visualization`);
  for (const [what, j] of [["/api/state", await apiCall("/api/state")], ["/api/extensions", ext], ["/api/import/chats", chats]]) {
    const hit = leaks(JSON.stringify(j)); check(hit.length === 0, `${what}: no personal identifiers${hit.length ? ` (${hit.join(", ")})` : ""}`);
  }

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
  handlers.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === "Runtime.exceptionThrown") errors.push(`uncaught: ${msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text}`);
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") errors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ""}`);
  });
  await S("Runtime.enable"); await S("Log.enable"); await S("Page.enable");
  await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
  const evaluate = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`evaluate failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  };
  const waitFor = async (expr, ms = 10000) => { const s0 = Date.now(); while (Date.now() - s0 < ms) { if (await evaluate(expr)) return; await sleep(80); } throw new Error(`timeout: ${expr}`); };
  const mouse = (x, y) => S("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(x), y: Math.round(y) });
  const center = (sel) => evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const park = () => mouse(VW - 6, VH - 6);
  const settle = () => evaluate(SETTLE);
  const shot = async (name, { freezeMs = 6000 } = {}) => {
    await settle();
    await evaluate(FREEZE(freezeMs)); // spinners, glows and background pans stop on one fixed frame
    await settle();
    // v1.3.18: First-Time Setup covers the whole window -> only 11 may show it (01-10 run with setup done)
    if (name !== "11-first-time-setup.png") check(await evaluate("!document.querySelector('.fls-root')"), `${name}: First-Time Setup overlay not shown`);
    const html = await evaluate("document.documentElement.outerHTML");
    const hit = leaks(html);
    check(hit.length === 0, `${name}: DOM privacy scan clean${hit.length ? ` (${hit.join(", ")})` : ""}`);
    const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: VW, height: VH, scale: 1 } });
    const file = path.join(outDir, name); fs.writeFileSync(file, Buffer.from(data, "base64"));
    results.push(file); console.log(`screenshot ${path.relative(ROOT, file)} (${Math.round(fs.statSync(file).size / 1024)} KB)`);
    // looping animations run on; one-shot ones stay finished (play() would restart them)
    await evaluate("(() => { for (const a of document.getAnimations()) { try { if (a.effect?.getComputedTiming?.().iterations === Infinity) a.play(); } catch { /* ignore */ } } return true; })()");
  };
  const load = async () => {
    await S("Page.navigate", { url: `${demo.url}/?noReveal=1#token=${token}` }); // honeycomb reveal skipped for stable shots
    await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd && !!document.querySelector('#dock .dock-pane')", 15000);
    await settle();
  };
  // Leave the app first (its debounced layout save would otherwise overwrite the new layout), then patch + reload.
  const relayout = async (patchFn) => {
    await S("Page.navigate", { url: "about:blank" });
    await waitFor("location.href === 'about:blank' && document.readyState === 'complete'", 5000);
    let prev = ""; // a save the old page sent just before leaving may still land: wait until the stored layout stops changing
    for (let i = 0; i < 40; i++) { const cur = JSON.stringify((await apiCall("/api/state")).settings.layout); if (cur === prev) break; prev = cur; await sleep(100); }
    const st = await apiCall("/api/state");
    await apiCall("/api/settings", { layout: { ...st.settings.layout, ...patchFn(st.settings.layout) } });
    await load();
  };
  const visibleIn = (scopeSel, want, pad = 8) => evaluate(`(() => { const b = document.querySelector(${JSON.stringify(scopeSel)}).getBoundingClientRect(); const want = ${JSON.stringify(want)};
    const els = [...document.querySelectorAll(${JSON.stringify(`${scopeSel} h3, ${scopeSel} h4, ${scopeSel} label, ${scopeSel} button, ${scopeSel} b, ${scopeSel} summary, ${scopeSel} .ext-row, ${scopeSel} li, ${scopeSel} .pbg-name`)})];
    return want.filter((w) => !els.some((e) => e.textContent.includes(w) && (() => { const r = e.getBoundingClientRect(); return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom - ${pad}; })())); })()`);
  // v1.3.10 live bee lines come from the real SSE worker_event stream: re-send until the page (re)connected and shows them
  const liveLines = async (events) => {
    const want = Object.fromEntries(Object.entries(events).map(([id, [, line]]) => [id, line]));
    const shown = `(() => { const want = ${JSON.stringify(want)}; return Object.entries(want).every(([id, line]) => [...document.querySelectorAll('#bees [data-bz-live]')].some((el) => el.dataset.bzLive === id && el.textContent === line && el.getBoundingClientRect().height > 0)); })()`;
    const s0 = Date.now();
    while (Date.now() - s0 < 8000) {
      for (const [workerId, [event]] of Object.entries(events)) demo.app.broadcast("worker_event", { workerId, role: "worker", providerId: store.state.workers.find((w) => w.id === workerId)?.providerId, event });
      if (await evaluate(shown)) return true;
      await sleep(120);
    }
    return false;
  };
  const scrollChatToLast = () => evaluate(`(() => { const s = document.querySelector('#chatScroll'); const kids = [...document.querySelectorAll('#chatList > *')].filter((e) => e.getBoundingClientRect().height > 0);
    const last = kids[kids.length - 1]; if (!last) return false; s.scrollTop += last.getBoundingClientRect().bottom - s.getBoundingClientRect().bottom + 18;
    const top = s.getBoundingClientRect().top; const cut = kids.find((e) => { const r = e.getBoundingClientRect(); return r.top < top - 1 && r.bottom > top + 1; });
    if (cut && cut.getBoundingClientRect().bottom - top < 120) s.scrollTop += cut.getBoundingClientRect().bottom - top + 6; // hide a sliver instead of showing it cut
    return true; })()`);
  // Appearance is saved 300 ms after the last change: wait until the server has it, so the next reload keeps it.
  const setLook = async (patch) => {
    await evaluate(`window.__hmd.setAppearance(${JSON.stringify(patch)}); true`);
    const s0 = Date.now();
    while (Date.now() - s0 < 5000) { const a = (await apiCall("/api/state")).settings.appearance || {}; if (Object.entries(patch).every(([k, v]) => a[k] === v)) return true; await sleep(100); }
    return false;
  };
  // fold the Finished section so running bees get the room (normal density shows the live lines)
  const foldFinished = async () => {
    await evaluate("(() => { const b = document.querySelector('#bees [data-toggle-finished]'); if (b && b.getAttribute('aria-expanded') === 'true') b.click(); return true; })()");
    await waitFor("document.querySelector('#bees [data-toggle-finished]')?.getAttribute('aria-expanded') === 'false'", 4000);
    await settle();
  };
  const densities = () => evaluate("window.__hmd.densities()");
  const HERO_LIVE = { "worker-auth-sync": [{ type: "tool", name: "Read", detail: "src/session_verify.js" }, "Reading session_verify.js"], "worker-cache-fix": [{ type: "tool", name: "Bash", detail: "npm test -- session" }, "Running tests"] };

  // ---- 01 main workspace (Minimalist Gen 1: merged sidebar, Queen Bee chat + worker bubble, docked question card, live bee lines)
  await load();
  check(!(await evaluate("location.hash.includes('token')")), "#token= stripped from the address bar");
  check(await evaluate("window.__hmd.layout().active") === "Minimalist Gen 1", "first launch uses the Minimalist Gen 1 profile");
  check(await evaluate("!document.querySelector('#hexRevealCanvas')"), "?noReveal=1 drops the honeycomb reveal cover");
  // open the Queen Bee thread, and start with the Finished bees folded (remembered per browser, like a user's choice):
  // the density fit then gives the running bees their full cards with live status lines from the first frame
  await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(demo.threadId)}); localStorage.setItem("hmd_bees_finished", "0"); true`);
  await relayout(() => ({ active: "Minimalist Gen 1", profiles: { "Minimalist Gen 1": mainTree() } }));
  await waitFor("document.querySelectorAll('.hb-pace').length >= 5 && !document.querySelector('#choiceDock').hidden", 8000);
  const main = await evaluate(`(() => {
    const r = (sel) => document.querySelector(sel)?.getBoundingClientRect();
    const chatPane = document.querySelector('.dock-pane[data-active=chat]');
    const heads = [...document.querySelectorAll('#dock .dock-head')].filter((h) => h.getBoundingClientRect().height > 0);
    const sec = (k) => document.querySelectorAll('#bees [data-sec=' + k + '] .bz-card').length;
    return {
      usage: document.querySelector('#usage').dataset.mode,
      paces: document.querySelectorAll('.hb-pace').length, cmds: document.querySelectorAll('#cmdSlot .cmd').length,
      cmdInline: !!chatPane && chatPane.contains(document.querySelector('#cmdDock')) && !document.querySelector('#cmdDock').hidden && !document.querySelector('.dock-pane[data-active=commands]'),
      composerH: Math.round(r('#composerBox').height),
      micInBox: document.querySelector('#composerBox').contains(document.querySelector('#btnChatVoice')),
      headMax: Math.max(...heads.map((h) => Math.round(h.getBoundingClientRect().height))), topbar: Math.round(r('.topbar').height),
      stageHeadHidden: !!chatPane && chatPane.dataset.stage === 'merged' && chatPane.querySelector('.dock-head').getBoundingClientRect().height === 0,
      usageHead: !!document.querySelector('.dock-pane[data-active=charts] .dock-head #uChips .u-chip') && !!document.querySelector('.dock-pane[data-active=charts] .dock-head #uToggle'),
      beesTitle: document.querySelector('.dock-tab[data-panel=bees] .t')?.textContent,
      secOrder: [...document.querySelectorAll('#bees [data-sec]')].map((x) => x.dataset.sec).join(','),
      queen: sec('queen'), queued: sec('queued'), buzzing: sec('buzzing'), finished: Number((document.querySelector('#bees [data-sec=finished] .bz-n')?.textContent || '').replace(/\\D/g, '')),
      pills: ['#btnComposerAdd', '#btnModel', '#btnPermissions'].every((q) => document.querySelector(q)?.getBoundingClientRect().height > 0),
      planTab: !!document.querySelector('#tabs .tab[data-tab=plan]'), browserTab: !!document.querySelector('#tabs .tab[data-tab=browser]'), schedTab: !!document.querySelector('#tabs .tab[data-tab=scheduled]'),
      choiceDock: /roll out the \\/v1\\/login rate limiter/.test(document.querySelector('#choiceDock').textContent),
      cards: document.querySelectorAll('#models .mcard').length,
      proj: document.querySelector('#threadList li.proj-group.on .proj-name, #threadList li.proj-group.on')?.textContent?.trim() };
  })()`);
  check(main.usage === "expanded" && main.paces >= 5, `Live Usage Expanded with ${main.paces} pace ticks`);
  check(main.cmds >= 13 && main.cmdInline, `Commands strip (${main.cmds} pills) attached inline above the chat box`);
  check(main.micInBox && main.composerH >= 38 && main.composerH <= 60, `slimline chat box with the mic inside (${main.composerH}px)`);
  check(main.headMax <= 28 && main.topbar <= 42, `slim headers: dock heads ${main.headMax}px (<= 28, v1.3.12 module heads), top bar ${main.topbar}px`);
  check(main.stageHeadHidden, "center stage uses the top-bar tabs only");
  check(main.usageHead, "single-row LIVE USAGE header with inline chips + toggle");
  check(main.beesTitle === "Bees" && main.secOrder === "queen,queued,buzzing,finished" && main.queen === 1 && main.queued === 1 && main.buzzing === 2 && main.finished === 6,
    `Bees panel: ${main.secOrder} · queen ${main.queen} · queued ${main.queued} · buzzing ${main.buzzing} · finished ${main.finished}`);
  const strip1 = await evaluate(STRIP_FITS);
  check(!strip1.overlap && strip1.fits, `Commands strip fits in one row without overlap (${strip1.w}px)`);
  check(Boolean(main.proj) && main.proj.includes("acme-web-app") && main.cards >= 5, `acme-web-app active · ${main.cards} model cards`);
  check(main.pills && main.planTab && main.browserTab && main.schedTab, "composer pills + Plan / Browser / Scheduled stage tabs present");
  check(main.choiceDock, "Queen Bee question card docked above the chat box");
  await foldFinished();
  const dens1 = await densities();
  check(dens1.bees === "normal", `right sidebar densities ${JSON.stringify(dens1)}`);
  check(await liveLines(HERO_LIVE), "running bee cards show their live status line");
  await scrollChatToLast();
  await waitFor("/^(\\d+%|Synced)$/.test(document.querySelector('#btnContext .ctx-pill-pct')?.textContent?.trim() || '')", 6000);
  await park();
  await shot("01-main-workspace.png");

  // v1.2.1 Scheduled stage tab: 2 synthetic tasks + 6 starter templates (checked, not one of the PNGs)
  await evaluate("document.querySelector('#tabs .tab[data-tab=scheduled]').click(); true");
  await waitFor("document.querySelectorAll('#view-scheduled .sched-item').length === 2", 6000);
  const sch = await evaluate(`(() => ({ tpl: document.querySelectorAll('#view-scheduled .sched-tpl').length, head: document.querySelector('#view-scheduled .sched-empty h2')?.textContent }))()`);
  check(sch.tpl === 6 && sch.head === "Schedule a task", `Scheduled panel: 2 tasks · ${sch.tpl} starter templates`);
  await evaluate("document.querySelector('#tabs .tab[data-tab=chat]').click(); true");

  // ---- 02 Minimal usage + hover tooltip + narrow right rail (icon-only collapse)
  await relayout(() => ({ active: "Minimalist Gen 1", profiles: { "Minimalist Gen 1": narrowTree() } }));
  await evaluate("document.querySelector('#uToggle').click(); true");
  await waitFor("document.querySelector('#usage').dataset.mode === 'minimal'", 4000);
  await settle();
  const narrow = await evaluate(`(() => { const p = (id) => document.querySelector('.dock-pane[data-active=' + id + ']');
    const pr = p('protocol'); const r = pr.getBoundingClientRect();
    const btns = [...pr.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0);
    const clipped = btns.filter((b) => { const q = b.getBoundingClientRect(); return q.left < r.left - 1 || q.right > r.right + 1 || b.scrollWidth > b.clientWidth + 1; }).map((b) => b.id || b.textContent.trim());
    const lbls = [...pr.querySelectorAll('.btn .lbl, .seg button .lbl')].filter((l) => getComputedStyle(l).display !== 'none').length;
    return { w: Math.round(r.width), narrow: ['protocol', 'charts', 'models', 'bees'].every((id) => p(id).hasAttribute('data-narrow')), btns: btns.length, clipped, lbls }; })()`);
  check(narrow.narrow && narrow.w < 360, `right rail narrowed to ${narrow.w}px: Protocol / Usage / Models / Bees panes in narrow mode`);
  const chips2 = await evaluate(`(() => { const c = document.querySelector('#uChips'); const b = c.getBoundingClientRect(); const kids = [...c.children];
    return { inHead: !!c.closest('.dock-head'), n: kids.length, pct: kids.filter((x) => x.querySelector('b') && getComputedStyle(x.querySelector('b')).display !== 'none').length,
      clipped: c.scrollWidth > c.clientWidth + 1 || kids.some((x) => { const q = x.getBoundingClientRect(); return q.left < b.left - 0.5 || q.right > b.right + 0.5; }) }; })()`);
  check(chips2.inHead && chips2.n >= 5 && chips2.pct === chips2.n && !chips2.clipped, `narrow LIVE USAGE header: ${chips2.n} compact % dots, nothing clipped (${JSON.stringify(chips2)})`);
  const strip2 = await evaluate(STRIP_FITS);
  check(!strip2.overlap && strip2.fits, `Commands strip fits in one row without overlap (${strip2.w}px)`);
  check(await evaluate("document.querySelector('.dock-pane[data-active=bees]').dataset.orient") === "vertical", "narrow Bees pane stays a vertical list (no cut-off cards)");
  check(narrow.btns >= 5 && narrow.lbls === 0 && narrow.clipped.length === 0, `Protocol & Wave: ${narrow.btns} icon-only buttons, 0 visible labels, 0 clipped${narrow.clipped.length ? ` (${narrow.clipped.join(", ")})` : ""}`);
  await scrollChatToLast();
  const marker = await center("#uTrackWk .u-marker[data-pid=gclaude]") || await center("#uTrackWk .u-marker");
  check(Boolean(marker), "Minimal weekly track has provider markers");
  if (marker) { await mouse(marker.x - 30, marker.y - 40); await mouse(marker.x, marker.y); }
  await waitFor("!document.querySelector('#uTip').hidden && /pace/.test(document.querySelector('#uTip').textContent)", 4000).catch(() => {});
  const tip = await evaluate(`(() => { const t = document.querySelector('#uTip'); const root = t.parentElement.closest('.dock-pane').getBoundingClientRect(); const r = t.getBoundingClientRect();
    return { shown: !t.hidden, text: t.textContent, inside: r.left >= root.left - 1 && r.right <= root.right + 1 }; })()`);
  check(tip.shown && /pace/.test(tip.text) && tip.inside, `instant hover tooltip inside the panel: "${tip.text}"`);
  await shot("02-minimal-usage-narrow.png");

  // ---- 03 custom profile with horizontal edge strips + hex grid surface + accent divider
  await park();
  await relayout((l) => ({ active: EDGE_PROFILE, profiles: { [EDGE_PROFILE]: edgeTree() }, aspectProfiles: { ...l.aspectProfiles, standard_16_9: EDGE_PROFILE } }));
  await evaluate("document.querySelector('#usage').dataset.mode === 'minimal' && document.querySelector('#uToggle').click(); true");
  const look0 = { ...((await apiCall("/api/state")).settings.appearance || {}) };
  check(await setLook({ surface: "pattern", pattern: "hex", dividerColor: "#8ab4f8", dividerWidth: 2, panelAlpha: 88, panelBlur: 6, bgDim: 0 }), "hex grid surface + accent divider saved");
  await evaluate("document.querySelector('#metricsWidget')?.hidden && document.querySelector('#btnMetrics').click(); true");
  await waitFor("document.body.dataset.surface === 'pattern' && document.body.dataset.pattern === 'hex' && document.querySelector('#usage').dataset.mode === 'expanded' && !document.querySelector('#metricsWidget').hidden && /\\d+%/.test(document.querySelector('#metricsWidget').textContent)", 8000);
  await settle();
  const orient = await evaluate("['metrics', 'charts', 'protocol'].map((id) => { const p = document.querySelector('.dock-pane[data-active=' + id + ']'); return id + ':' + (p?.dataset.orient || 'none'); })");
  check(await evaluate("window.__hmd.layout().active") === EDGE_PROFILE, `custom layout profile '${EDGE_PROFILE}' active`);
  check(orient.every((o) => o.endsWith(":horizontal")), `wide + short edge docks switch to horizontal strip mode (${orient.join(", ")})`);
  check(await liveLines(HERO_LIVE), "custom layout: running bee cards show their live status line");
  await scrollChatToLast();
  await park();
  await shot("03-horizontal-dock-custom.png");
  const back0 = Object.fromEntries(["surface", "pattern", "dividerColor", "dividerWidth", "panelAlpha", "panelBlur", "bgDim"].filter((k) => k in look0).map((k) => [k, look0[k]]));
  check(await setLook(back0), `default look restored (${JSON.stringify(back0)})`);
  await evaluate("!document.querySelector('#metricsWidget').hidden && document.querySelector('#btnMetrics').click(); true"); // System Metrics back off
  await waitFor("document.querySelector('#metricsWidget').hidden", 4000);

  // ---- 04 Settings › Extensions (synthetic skills / rules / masked MCP / theme plugin / bridge preview)
  await relayout((l) => ({ active: "Minimalist Gen 1", aspectProfiles: { ...l.aspectProfiles, standard_16_9: "Minimalist Gen 1" } }));
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("!!document.querySelector('.modal .set-nav [data-sec=extensions]')", 6000);
  await evaluate("document.querySelector('.modal .set-nav [data-sec=extensions]').click(); true");
  await waitFor("!!document.querySelector('.modal [data-content=extensions] .ext-pill') && document.querySelectorAll('.modal [data-content=extensions] .ext-row').length >= 4", 8000);
  await settle();
  await evaluate(`(() => { const b = document.querySelector('.set-body'); const el = document.querySelector('[data-content=extensions]'); b.scrollTop = el.offsetTop - 14; document.querySelectorAll('.set-nav [data-sec]').forEach((x) => x.classList.toggle('on', x.dataset.sec === 'extensions')); return true; })()`);
  await settle();
  const extText = await evaluate("document.querySelector('[data-content=extensions]').textContent");
  check(["/code-review", "/test-writer", "/docs-polish", "AGENTS.md", "CLAUDE.md", "github-mcp", "postgres-readonly", "API_TOKEN=••••", "Graphite Glow Theme", "Cross-CLI Bridges", "Apply Bridge"].every((w) => extText.includes(w)), "extensions panel shows synthetic skills, rules, masked MCP, theme plugin and bridge controls");
  const extMissing = await visibleIn(".set-body", ["/code-review", "/test-writer", "/docs-polish", "AGENTS.md", "github-mcp", "postgres-readonly", "docs-search", "Graphite Glow Theme", "Cross-CLI Bridges"]);
  check(extMissing.length === 0, `skills, rules, MCP servers, theme plugin and bridges visible in one view${extMissing.length ? ` (missing: ${extMissing.join(", ")})` : ""}`);
  await park();
  await shot("04-extensions-bridges.png");
  await evaluate("document.querySelector('.set-close').click(); true");
  await waitFor("document.querySelector('#modalBack').hidden", 4000);

  // ---- 05 ↓ Import modal (one chat already imported -> "Imported ✓")
  const flaky = chats.chats.find((c) => c.title.startsWith("Fix the flaky cart totals"));
  if (flaky) await apiCall("/api/import/chats", { items: [{ source: flaky.source, id: flaky.id }] });
  await evaluate("document.querySelector('#importThreads').click(); true");
  await waitFor("document.querySelectorAll('.import-modal .imp-row').length >= 7", 8000);
  const imp = await evaluate("(() => ({ rows: [...document.querySelectorAll('.import-modal .imp-row b')].map((b) => b.textContent), done: document.querySelectorAll('.import-modal .btn.done').length, src: [...new Set([...document.querySelectorAll('.import-modal .imp-row .ext-badge')].map((b) => b.textContent))] }))()");
  check(imp.rows.length === 7 && imp.src.length === 3 && imp.done === 2, `import modal: ${imp.rows.length} synthetic chats from ${imp.src.join(" / ")}, ${imp.done} already imported`);
  await evaluate("document.activeElement?.blur(); true");
  await park();
  await shot("05-chat-import-modal.png");
  await evaluate("document.querySelector('.import-modal [data-x]').click(); true");

  // ---- 06 Settings › Appearance: the 4 UI style presets, Claude Code applied live
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("document.querySelectorAll('.modal .style-card').length === 4", 6000);
  await evaluate("document.querySelector('.modal .style-card[data-style=claude]').click(); true");
  await waitFor("document.body.dataset.style === 'claude'", 4000);
  await evaluate(`(() => { const b = document.querySelector('.set-body'); const h = [...b.querySelectorAll('h3')].find((x) => x.textContent.startsWith('UI Style')); b.scrollTop = h.closest('.set-sec').offsetTop - 12; return true; })()`);
  await settle();
  const styleMissing = await visibleIn(".set-body", ["UI Style", "Minimalist Gen 1 (Default)", "Command Center (Gen 2)", "Codex / GPT", "Claude Code", "Color Theme"]);
  check(styleMissing.length === 0, `4 UI style presets visible in one view${styleMissing.length ? ` (missing: ${styleMissing.join(", ")})` : ""}`);
  await park();
  await shot("06-visual-customizer.png");

  // ---- 08 Dockable Plan (planned.md) checklist + Built-In Interactive Browser side by side (default graphite minimal theme)
  await apiCall("/api/settings", { style: "minimal" });
  await relayout((l) => ({ active: "Plan & Browser", profiles: { ...l.profiles, "Plan & Browser": planBrowserTree() }, aspectProfiles: { ...l.aspectProfiles, standard_16_9: "Plan & Browser" } }));
  await waitFor("document.body.dataset.surface !== 'pattern' && document.querySelectorAll('#view-plan .plan-wave').length >= 1 && !!document.querySelector('#view-browser .br-bar')", 8000);
  await settle();
  const pbOk = await evaluate(`(() => ({ style: document.body.dataset.style, waves: document.querySelectorAll('#view-plan .plan-wave').length, items: document.querySelectorAll('#view-plan .plan-item').length, browser: !!document.querySelector('#view-browser .br-url') }))()`);
  check(pbOk.style === "minimal" && pbOk.waves >= 1 && pbOk.items >= 2 && pbOk.browser, `Plan checklist (${pbOk.waves} waves, ${pbOk.items} items) + Built-in Browser side by side (${pbOk.style} style)`);
  await scrollChatToLast();
  await park();
  await shot("08-plan-and-browser.png");

  // ---- 10 v1.3.10 Bees panel: 4 running bees, each with its live single-line status (from the real worker_event stream)
  const ago = (sec) => Date.now() - sec * 1000;
  store.upsertWorker({ id: "worker-badge-ui", name: "worker-badge-ui", threadId: null, role: "worker", providerId: "codex", effort: "medium", task: "Show the live session count on the header badge", status: "working", startedAt: ago(75), readOnly: false });
  store.upsertWorker({ id: "worker-skew-tests", name: "worker-skew-tests", threadId: null, role: "worker", providerId: "qwen", effort: "medium", task: "Add clock-skew cases to the session tests", status: "working", startedAt: ago(140), readOnly: false });
  store.upsertWorker({ id: "worker-cache-warm", waitReason: "Waiting for a free worker slot (4 / 4 in use)" });
  await relayout((l) => ({ active: "Minimalist Gen 1", profiles: { ...l.profiles, "Minimalist Gen 1": beesTree() }, aspectProfiles: { ...l.aspectProfiles, standard_16_9: "Minimalist Gen 1" } }));
  const BEES_LIVE = {
    "worker-auth-sync": [{ type: "tool", name: "Read", detail: "src/session_verify.js" }, "Reading session_verify.js"],
    "worker-cache-fix": [{ type: "tool", name: "Grep", detail: "invalidateSession" }, "Searching the code"],
    "worker-badge-ui": [{ type: "tool", name: "Edit", detail: "web/badge.html" }, "Editing badge.html"],
    "worker-skew-tests": [{ type: "tool", name: "Bash", detail: "npm test -- session" }, "Running tests"],
  };
  await foldFinished();
  check(await liveLines(BEES_LIVE), "4 running bees show Reading / Searching / Editing / Running tests live lines");
  const bz = await evaluate("(() => ({ buzzing: document.querySelectorAll('#bees [data-sec=buzzing] .bz-card').length, density: window.__hmd.densities().bees || '' }))()");
  check(bz.buzzing === 4 && bz.density === "normal", `Bees panel: ${bz.buzzing} buzzing cards, ${bz.density || "normal"} density`);
  await scrollChatToLast();
  await park();
  await shot("10-bees-live-status.png");
  store.upsertWorker({ id: "worker-badge-ui", status: "done", endedAt: Date.now(), output: "Header badge shows the live session count." });
  store.upsertWorker({ id: "worker-skew-tests", status: "done", endedAt: Date.now(), output: "Added 6 clock-skew cases; all pass." });
  store.upsertWorker({ id: "worker-cache-warm", waitReason: "Waiting for a free worker slot (2 / 2 in use)" });

  // ---- 07 v1.3.9 / v1.3.10 whole-zone backgrounds: 3 synthetic images (Left Sidebar · Right Sidebar · Main Chat)
  const ARTS = { left_sidebar: ["mountains", 7], right_sidebar: ["dunes", 11], main_chat: ["night", 3] };
  for (const [zone, [kind, seed]] of Object.entries(ARTS)) await apiCall("/api/bg/panel-image", { scope: "zone", targetId: zone, dataUrl: await evaluate(ART(kind, seed)) });
  await apiCall("/api/settings", { bgSlideshow: { animation: "pan_zoom", animationSec: 40 } }); // shown in 09 (Main Chat follows it)
  const zs = (await apiCall("/api/state")).settings.zoneBackgrounds || {};
  check(["left_sidebar", "right_sidebar", "main_chat"].every((z) => zs[z]?.mode === "image"), "3 zone background images stored (Left Sidebar · Right Sidebar · Main Chat)");
  await relayout((l) => ({ active: "Minimalist Gen 1", profiles: { ...l.profiles, "Minimalist Gen 1": mainTree() } }));
  await foldFinished();
  // every background image the page uses (own + ::before / ::after layers) is fetched and decoded before the capture
  const bgUrls = `(() => { const out = new Set(); for (const el of document.querySelectorAll('body, body *')) for (const pe of [null, '::before', '::after']) { const v = getComputedStyle(el, pe).backgroundImage; for (const m of v.matchAll(/url\\("?([^")]+)"?\\)/g)) if (m[1].includes('/api/bg/')) out.add(m[1]); } return [...out]; })()`;
  await waitFor(`${bgUrls}.length >= 3`, 8000);
  const decoded = await evaluate(`Promise.all(${bgUrls}.map((u) => { const i = new Image(); i.src = u; return i.decode().then(() => i.naturalWidth); }))`);
  check(decoded.length >= 3 && decoded.every((w) => w === 1400), `zone background images decoded (${decoded.join(", ")} px wide)`);
  check(await liveLines(HERO_LIVE), "running bee cards keep their live status line over the zone background");
  await scrollChatToLast();
  await park();
  await shot("07-zone-backgrounds.png", { freezeMs: 9000 });

  // ---- 09 Options › Appearance › Backgrounds › Global (Image animation + Pan speed). Since v1.3.13 / v1.3.14 the Options
  // tree gives every background its own page: Global here, Left Side Panel / Right Side Panel / Main Chat beside it in the nav.
  // context-sensitive controls (v1.3.13): Image animation + Pan speed only show once the global background is an image ->
  // a 4th synthetic canvas image through the real upload API (after 07, so the zone shot is unchanged)
  await apiCall("/api/appearance/background", { dataUrl: await evaluate(ART("dunes", 5)) });
  await waitFor("document.body.dataset.surface === 'image'", 8000);
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("!!document.querySelector('.modal [data-leaf=\"appearance::bg_global\"]')", 8000);
  await evaluate("document.querySelector('.modal [data-leaf=\"appearance::bg_global\"]').click(); true");
  await waitFor("document.querySelector('.modal [data-opt-title]')?.textContent.trim() === 'Global' && !document.querySelector('[data-bg-global]').hidden && !document.querySelector('[data-bgs-pan-wrap]').hidden", 8000);
  await evaluate("document.querySelector('.set-body').scrollTop = 0; true");
  await settle();
  const bgs = await evaluate(`(() => ({ anim: document.querySelector('select[data-bgs-anim]').selectedOptions[0]?.textContent, sec: document.querySelector('[data-bgs-animv]').textContent,
    title: document.querySelector('[data-opt-title]').textContent.trim(), active: document.querySelector('.opt-leaf.on, .opt-leaf[aria-current]')?.dataset.leaf || '',
    nav: ['appearance::bg_global', 'appearance::bg_left', 'appearance::bg_right', 'appearance::bg_chat'].filter((id) => document.querySelector('[data-leaf="' + id + '"]')?.getBoundingClientRect().height > 0).length }))()`);
  check(/^Pan & Zoom/.test(bgs.anim) && bgs.sec === "40s" && bgs.title === "Global" && bgs.nav === 4, `background settings: Global page · ${bgs.anim} · ${bgs.sec} · ${bgs.nav}/4 background pages in the nav`);
  const bgMissing = await visibleIn(".set-body", ["Image animation", "Pan speed"]);
  check(bgMissing.length === 0, `Image animation and Pan speed visible in one view${bgMissing.length ? ` (missing: ${bgMissing.join(", ")})` : ""}`);
  await park();
  await shot("09-background-settings.png");

  // ---- 11 v1.3.18 First-Time Setup (Split-Screen Welcome), opened through the real Options › Window & Tray button (the
  // demo keeps onboarding.completed === true, so nothing is changed or saved). Smart Default is built by the server from
  // the demo server's fake discovery (synthetic CLIs only).
  await evaluate("document.querySelector('.modal [data-leaf=\"window::tray\"]').click(); true");
  await waitFor("!!document.querySelector('.modal [data-wsetup]')", 8000);
  await evaluate("document.querySelector('.modal [data-wsetup]').click(); true");
  await waitFor("!!document.querySelector('.fls-root [data-fls-tool]') && document.querySelectorAll('.fls-root [data-fls-summary] li').length >= 2 && !/Scanning/.test(document.querySelector('.fls-root [data-fls-summary]').textContent)", 10000);
  await waitFor("!document.querySelector('.modal [data-wsetup]')", 5000);
  await settle();
  const fls = await evaluate(`(() => { const root = document.querySelector('.fls-root'); const r = root.getBoundingClientRect(); const apply = root.querySelector('[data-fls-smart-apply]'); const ar = apply.getBoundingClientRect();
    const clipped = [...root.querySelectorAll('h1, h2, p, li, b, span, button, small')].filter((e) => e.getBoundingClientRect().height > 0 && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflow !== 'visible').map((e) => e.textContent.trim().slice(0, 24));
    const scrolls = [...root.querySelectorAll('.fls-rail, .fls-body')].filter((e) => e.scrollHeight > e.clientHeight + 1).map((e) => e.className);
    return { full: r.left === 0 && r.top === 0 && Math.round(r.width) === ${VW} && Math.round(r.height) === ${VH}, step: root.querySelector('[data-fls-step][aria-current]')?.dataset.flsStep,
      tools: root.querySelectorAll('[data-fls-tool]').length, ready: root.querySelectorAll('[data-fls-tool].ok').length, summary: [...root.querySelectorAll('[data-fls-summary] li')].map((l) => l.textContent),
      apply: apply.textContent.trim(), applyOn: !apply.disabled && ar.height > 0 && ar.bottom <= ${VH}, clipped, scrolls }; })()`);
  check(fls.full && fls.step === "tools", `First-Time Setup covers the full ${VW}x${VH} window on step 1 (${fls.step})`);
  check(fls.tools >= 5 && fls.ready >= 4, `detected synthetic AI tools: ${fls.ready} ready of ${fls.tools}`);
  check(fls.apply === "Use Smart Default" && fls.applyOn && fls.summary.some((l) => /queen/i.test(l)), `live Smart Default card: ${fls.summary.join(" | ")}`);
  check(fls.clipped.length === 0 && fls.scrolls.length === 0, `no clipped text and no scrolled column${fls.clipped.length || fls.scrolls.length ? ` (${[...fls.clipped, ...fls.scrolls].join(", ")})` : ""}`);
  await park();
  await shot("11-first-time-setup.png");
  check((await apiCall("/api/state")).settings.onboarding?.completed === true, "capturing 11 saved nothing: onboarding stays completed");

  // ---- 12 v1.3.16 Options › Browser Import & Passwords. Browser detection reads %LOCALAPPDATA% / %APPDATA% at request time,
  // so for this one capture both point at SYNTHETIC browser profile folders inside the throwaway demo folder (never this
  // PC's real browsers); restored right after. The vault holds synthetic example.com logins (DPAPI-encrypted in the demo
  // data folder) imported through the real CSV API; the repeated GitHub login shows the duplicate-conflict tag.
  const fakeLocal = path.join(demo.homeDir, "AppData", "Local"); const fakeRoaming = path.join(demo.homeDir, "AppData", "Roaming");
  // two synthetic Chrome profiles: proves the v1.3.18 fix — "Google Chrome" stays whole and the "Detected · 2 profiles"
  // pill wraps to its own line in the 210 px grid cell (the "no truncated names" check below fails on any clipping)
  write(path.join(fakeLocal, "Google", "Chrome", "User Data", "Default", "Bookmarks"), "{}");
  write(path.join(fakeLocal, "Google", "Chrome", "User Data", "Profile 1", "Bookmarks"), "{}");
  write(path.join(fakeLocal, "Microsoft", "Edge", "User Data", "Default", "Bookmarks"), "{}");
  write(path.join(fakeRoaming, "Mozilla", "Firefox", "Profiles", "demo.default-release", "places.sqlite"), "");
  const csv = ["name,url,username,password", "github.com,https://github.com,demo-dev@example.com,demo-pass-1",
    "github.com,https://github.com,demo-dev@example.com,demo-pass-2", "acme staging,https://staging.acme.example,qa-bot@example.com,demo-pass-3",
    "Linear,https://linear.app/login,demo-dev@example.com,demo-pass-4", "npm,https://www.npmjs.com/login,acme-ci,demo-pass-5"].join("\n");
  const vimp = await apiCall("/api/browser-data/vault/import-csv", { csv, sourceLabel: "Chrome export (demo)" });
  check((vimp.added ?? vimp.imported ?? 0) >= 4 || (await apiCall("/api/browser-data/vault")).items?.length >= 4, `synthetic vault: ${JSON.stringify(vimp).slice(0, 120)}`);
  // leave the app first: re-navigating to the same URL with only a new #token is a same-document jump (no reload), which
  // would keep the 11 overlay on screen
  await S("Page.navigate", { url: "about:blank" });
  await waitFor("location.href === 'about:blank' && document.readyState === 'complete'", 5000);
  await load();
  check(await evaluate("!document.querySelector('.fls-root')"), "fresh page load after 11: First-Time Setup closed");
  const realEnv = { LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA };
  try {
    process.env.LOCALAPPDATA = fakeLocal; process.env.APPDATA = fakeRoaming;
    await evaluate("document.querySelector('#btnSettings').click(); true");
    await waitFor("!!document.querySelector('.modal [data-leaf=\"browser_import\"]')", 8000);
    await evaluate("document.querySelector('.modal [data-leaf=\"browser_import\"]').click(); true");
    await waitFor("document.querySelectorAll('.modal .bi-brow').length >= 7 && document.querySelectorAll('.modal .bi-vrow').length >= 4", 10000);
  } finally {
    for (const [k, v] of Object.entries(realEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  // end the view exactly under the 3rd vault login: the 4th starts behind the sticky Close / Save bar (the visible bottom of
  // .set-body), so no row is shown cut in half
  const VIS_BOTTOM = "Math.min(document.querySelector('.set-body').getBoundingClientRect().bottom, document.querySelector('.modal .set-actions').getBoundingClientRect().top)";
  await evaluate(`(() => { const b = document.querySelector('.set-body'); b.scrollTop = 0; const v = document.querySelectorAll('.modal .bi-vrow')[3].getBoundingClientRect();
    b.scrollTop = Math.max(0, Math.floor(v.top - ${VIS_BOTTOM})); return true; })()`);
  await settle();
  const bi = await evaluate(`(() => { const sb = document.querySelector('.set-body').getBoundingClientRect(); const b = { top: sb.top, bottom: ${VIS_BOTTOM} }; const inView = (e) => { const r = e.getBoundingClientRect(); return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom - 4; };
    const rows = [...document.querySelectorAll('.modal .bi-brow')]; const v = [...document.querySelectorAll('.modal .bi-vrow')];
    return { detected: rows.filter((r) => !r.classList.contains('missing')).map((r) => r.querySelector('.bi-bname').textContent + (r.querySelector('.bi-tag')?.textContent.includes('profiles') ? ' (' + r.querySelector('.bi-tag').textContent.split('· ')[1] + ')' : '')),
      rows: rows.length, rowsIn: rows.filter(inView).length, vault: v.length, vaultIn: v.filter(inView).length, conflict: document.querySelectorAll('.modal .bi-conflict').length,
      plain: document.querySelectorAll('.modal .bi-vpw').length, cut: [...document.querySelectorAll('.modal .bi-bname, .modal .bi-vsite, .modal .bi-vsub, .modal .bi-tag')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent),
      partial: [...v, ...document.querySelectorAll('.modal .set-body h3, .modal .set-body .opt-crumb, .modal [data-opt-title]')].filter((e) => { const r = e.getBoundingClientRect(); return r.height > 0 && r.bottom > b.top && r.top < b.bottom && !inView(e); }).map((e) => e.textContent.trim().slice(0, 20)), title: document.querySelector('.modal [data-opt-title]')?.textContent.trim() }; })()`);
  check(bi.detected.length === 3 && bi.rows === 7 && bi.rowsIn === 7, `synthetic browsers: ${bi.detected.join(", ")} detected · ${bi.rowsIn}/${bi.rows} rows in view`);
  check(bi.cut.length === 0 && bi.partial.length === 0, `no truncated names and no half-shown rows${bi.cut.length || bi.partial.length ? ` (${[...bi.cut, ...bi.partial].join(", ")})` : ""}`);
  check(bi.vault >= 4 && bi.vaultIn >= 3 && bi.conflict >= 1 && bi.plain === 0, `password vault: ${bi.vaultIn}/${bi.vault} logins in view, ${bi.conflict} conflict tag, 0 revealed passwords`);
  const vhtml = await evaluate("document.documentElement.outerHTML");
  check(!/demo-pass-\d/.test(vhtml), "no vault password text anywhere in the page");
  await park();
  await shot("12-browser-import-passwords.png");
} catch (e) {
  errors.push(`script: ${e.message}`);
} finally {
  await cleanup();
  clearTimeout(hardTimer);
}

if (demoBaseDir) { if (fs.existsSync(demoBaseDir)) errors.push("synthetic demo folder was not removed"); else notes.push("ok   synthetic demo folder removed"); }
if (isWin && profile) {
  let left = [];
  for (let i = 0; i < 6; i++) { left = await leftoverProcesses(path.basename(profile)); if (!left.length) break; await sleep(500); }
  if (left.length) errors.push(`leftover processes: ${left.join(", ")}`);
  else notes.push("ok   0 leftover Chrome / Edge / PowerShell / helper processes");
}
for (const f of results) if (!(fs.statSync(f).size > 10_000)) errors.push(`screenshot too small: ${f}`);
console.log(notes.join("\n"));
console.log(`\nscreenshots: ${results.length}/${SHOTS} · ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(errors.length ? `ERRORS (${errors.length}):\n${errors.join("\n")}` : "0 console errors · 0 uncaught page errors · 0 failed checks · 0 privacy hits");
process.exitCode = errors.length || results.length !== SHOTS ? 1 : 0;
