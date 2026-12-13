// v1.2.7 GitHub showcase screenshots (docs/screenshots/*.png, 1440x900 + the 1920x1240 splash): boots the demo server
// against 100 % SYNTHETIC data and drives headless Chrome / Edge over the DevTools protocol (zero dependencies).
//   01-main-workspace.png         Minimalist Gen 1 workspace with an imported rich Codex chat (pasted screenshot preview,
//                                 inline sandboxed chart, "Created 3 files" card), borderless slim pane headers with a small
//                                 inline ↗, the pinned "+ New chat" row, Commands inline above the slimline chat box,
//                                 Context % pill, single-row LIVE USAGE header, 4-section Bees panel
//   02-minimal-usage-narrow.png   Live Usage Minimal + instant hover tooltip, narrow right rail (icon-only collapse)
//   03-horizontal-dock-custom.png custom profile with wide + short edge docks (horizontal strip mode), hex grid + accent divider
//   04-extensions-bridges.png     Settings › Extensions: synthetic skills / rules / masked MCP / theme plugin / bridge preview
//   05-chat-import-modal.png      ↓ Import modal with synthetic Claude Code / Codex / Antigravity chats
//   06-visual-customizer.png      Settings › Appearance: the 4 UI style presets (Minimalist / Command Center / Codex / Claude
//                                 Code) with the Claude Code preset applied live, + the color themes
//   07-splash-screen.png          the dynamic transparent splash (web/splash.html?preview=1) over a dark slate backdrop:
//                                 golden glow + floor-tile reflection, electric hole flashes, dripping honey, pixel bees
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
const HARD_TIMEOUT_MS = 180_000;
const SHOTS = 7;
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
let demo = null; let browser = null; let ws = null; let profile = null; let cleaned = null; let demoDataDir = null;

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
    for (const dir of [profile, demoDataDir]) for (let i = 0; i < 10 && dir && fs.existsSync(dir); i++) { try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(200); } }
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
const edgeTree = () => col([
  row([T(["projects"]), T(["metrics"])], [40, 60]),
  row([stage(["chat", "diffs", "terminal", "board", "arcade"], 12), col([T(["charts"]), T(["bees", "models"])], [32, 68])], [57, 43]),
  row([T(["threads"]), T(["protocol"])], [40, 60]),
], [13, 66, 21]); // v1.2.2 / v1.2.7: taller bottom strip so every Threads row (incl. the rich Codex chat) stays visible
// v1.2.2: right rail split for 01 so the LIVE 5-HOUR chart is fully visible above Model Controls / Protocol / Bees
const mainTree = () => { const t = builtinTree("Minimalist Gen 1"); t.children[2].sizes = [42, 18.5, 14.9, 24.6]; return t; };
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

try {
  const tmpRoot = isWin && process.env.PUBLIC && fs.existsSync(process.env.PUBLIC) ? process.env.PUBLIC : os.tmpdir();
  demo = await startDemo({ port: 0, tmpRoot, names: { user: "Demo", projects: PROJECTS }, serverOptions: { requireAuth: true } });
  demoDataDir = demo.dataDir;
  const token = demo.app.accessToken;
  const check = (ok, what) => { if (ok) notes.push(`ok   ${what}`); else errors.push(`check failed: ${what}`); };
  check(path.resolve(demo.homeDir).startsWith(path.resolve(demo.dataDir)) && path.resolve(demo.homeDir) !== path.resolve(os.homedir()), "server homeDir is a synthetic folder inside the throwaway data folder");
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

  // richer synthetic conversation in the Queen Bee thread
  const { store } = demo.app;
  store.addMessage(demo.threadId, { role: "user", text: "/a /high Add a sliding-window rate limit to /v1/login [context: src/middleware/]" });
  store.addMessage(demo.threadId, { role: "queen", text: "- Routed to Astra (Codex) at high effort — limiter + tests in src/middleware/\n- worker-auth-sync keeps the session fix; I'll review both diffs before ticking Wave 4", meta: { providerId: "fable" } });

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
  const shot = async (name) => {
    const html = await evaluate("document.documentElement.outerHTML");
    const hit = leaks(html);
    check(hit.length === 0, `${name}: DOM privacy scan clean${hit.length ? ` (${hit.join(", ")})` : ""}`);
    const { data } = await S("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: VW, height: VH, scale: 1 } });
    const file = path.join(outDir, name); fs.writeFileSync(file, Buffer.from(data, "base64"));
    results.push(file); console.log(`screenshot ${path.relative(ROOT, file)} (${Math.round(fs.statSync(file).size / 1024)} KB)`);
  };
  const load = async () => {
    await S("Page.navigate", { url: `${demo.url}/?noReveal=1#token=${token}` }); // honeycomb reveal skipped for stable shots
    await waitFor("document.readyState === 'complete' && !!document.querySelector('#models .mcard') && !!window.__hmd && !!document.querySelector('#dock .dock-pane')", 15000);
    await sleep(900);
  };
  // Leave the app first (its debounced layout save would otherwise overwrite the new layout), then patch + reload.
  const relayout = async (patchFn) => {
    await S("Page.navigate", { url: "about:blank" }); await sleep(700);
    const st = await apiCall("/api/state");
    await apiCall("/api/settings", { layout: { ...st.settings.layout, ...patchFn(st.settings.layout) } });
    await load();
  };
  const visibleIn = (scopeSel, want, pad = 8) => evaluate(`(() => { const b = document.querySelector(${JSON.stringify(scopeSel)}).getBoundingClientRect(); const want = ${JSON.stringify(want)};
    const els = [...document.querySelectorAll(${JSON.stringify(`${scopeSel} h3, ${scopeSel} h4, ${scopeSel} label, ${scopeSel} button, ${scopeSel} b, ${scopeSel} summary, ${scopeSel} .ext-row, ${scopeSel} li`)})];
    return want.filter((w) => !els.some((e) => e.textContent.includes(w) && (() => { const r = e.getBoundingClientRect(); return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom - ${pad}; })())); })()`);

  // ---- 01 main workspace (first launch = Minimalist Gen 1, graphite default, Live Usage Expanded)
  await load();
  check(!(await evaluate("location.hash.includes('token')")), "#token= stripped from the address bar");
  check(await evaluate("window.__hmd.layout().active") === "Minimalist Gen 1", "first launch uses the Minimalist Gen 1 profile");
  check(await evaluate("!document.querySelector('#hexRevealCanvas')"), "?noReveal=1 drops the honeycomb reveal cover");
  await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(richId)}); true`); // open the rich Codex chat
  await relayout(() => ({ active: "Minimalist Gen 1", profiles: { "Minimalist Gen 1": mainTree() } }));
  await evaluate("document.querySelector('#btnMetrics').click(); true");
  await waitFor("!document.querySelector('#metricsWidget').hidden", 8000);
  await sleep(2500); // a couple of live metric samples
  const main = await evaluate(`(() => {
    const r = (sel) => document.querySelector(sel)?.getBoundingClientRect();
    const chatPane = document.querySelector('.dock-pane[data-active=chat]');
    const heads = [...document.querySelectorAll('#dock .dock-head')].filter((h) => h.getBoundingClientRect().height > 0);
    const sec = (k) => document.querySelectorAll('#bees [data-sec=' + k + '] .bz-card').length;
    return {
      usage: document.querySelector('#usage').dataset.mode,
      paces: document.querySelectorAll('.hb-pace').length, cmds: document.querySelectorAll('#cmdSlot .cmd').length,
      cmdInline: !!chatPane && chatPane.contains(document.querySelector('#cmdDock')) && !document.querySelector('#cmdDock').hidden && !document.querySelector('.dock-pane[data-active=commands]'),
      cmdAbove: r('#cmdDock').bottom <= r('#composerBox').top + 1 && r('#cmdDock').top >= r('#chatScroll').bottom - 1, cmdH: Math.round(r('#cmdDock').height),
      composerH: Math.round(r('#composerBox').height), voiceFooter: !!document.querySelector('.voice-strip, #voiceStrip'), voiceBarHidden: document.querySelector('#voiceBar').hidden,
      micInBox: document.querySelector('#composerBox').contains(document.querySelector('#btnChatVoice')),
      headMax: Math.max(...heads.map((h) => Math.round(h.getBoundingClientRect().height))), topbar: Math.round(r('.topbar').height),
      gitH: Math.round(r('#gitInd').height), stageHeadHidden: !!chatPane && chatPane.dataset.stage === 'merged' && chatPane.querySelector('.dock-head').getBoundingClientRect().height === 0,
      usageHead: !!document.querySelector('.dock-pane[data-active=charts] .dock-head #uChips .u-chip') && !!document.querySelector('.dock-pane[data-active=charts] .dock-head #uToggle'),
      usageLabels: [...document.querySelectorAll('.dock-pane[data-active=charts] *')].filter((e) => e.children.length === 0 && /^live usage$/i.test(e.textContent.trim()) && e.getBoundingClientRect().height > 0).length,
      chipsClipped: (() => { const c = document.querySelector('#uChips'); const b = c.getBoundingClientRect(); return c.scrollWidth > c.clientWidth + 1 || [...c.children].some((x) => { const q = x.getBoundingClientRect(); return q.left < b.left - 0.5 || q.right > b.right + 0.5; }); })(),
      beesTitle: document.querySelector('.dock-tab[data-panel=bees] .t')?.textContent,
      secOrder: [...document.querySelectorAll('#bees [data-sec]')].map((x) => x.dataset.sec).join(','),
      queen: sec('queen'), queued: sec('queued'), buzzing: sec('buzzing'), finished: sec('finished'),
      groups: [...document.querySelectorAll('#threadList .thread-group [data-origin]')].map((b) => b.dataset.origin).sort().join(','),
      pills: ['#btnComposerAdd', '#btnModel', '#btnPermissions'].every((q) => document.querySelector(q)?.getBoundingClientRect().height > 0) && /Turbo/.test(document.querySelector('#btnPermissions').textContent),
      schedTab: !!document.querySelector('#tabs .tab[data-tab=scheduled]'),
      cards: document.querySelectorAll('#models .mcard').length, proj: document.querySelector('#threadList li.proj-group.on')?.textContent };
  })()`);
  check(main.usage === "expanded" && main.paces >= 5, `Live Usage Expanded with ${main.paces} pace ticks`);
  check(main.cmds >= 13 && main.cmdInline && main.cmdAbove && main.cmdH <= 30, `Commands strip (${main.cmds} pills) attached inline right above the chat box (${main.cmdH}px tall, no own title bar)`);
  check(!main.voiceFooter && main.voiceBarHidden && main.micInBox, "no permanent voice footer; mic button inside the chat box (voice bar closed)");
  check(main.composerH >= 38 && main.composerH <= 46, `slimline chat box (${main.composerH}px)`);
  check(main.headMax <= 26 && main.topbar <= 39 && main.gitH <= 26, `slimline headers: dock heads <= ${main.headMax}px, git strip ${main.gitH}px, top bar ${main.topbar}px`);
  check(main.stageHeadHidden, "center stage uses the top-bar tabs only (no duplicate inner tab bar)");
  check(main.usageHead && main.usageLabels === 1 && !main.chipsClipped, "single-row LIVE USAGE header with inline chips + toggle (one label, nothing clipped)");
  check(main.beesTitle === "Bees" && main.secOrder === "queen,queued,buzzing,finished" && main.queen === 1 && main.queued === 1 && main.buzzing === 2 && main.finished === 6,
    `Bees panel: ${main.secOrder} · queen ${main.queen} · queued ${main.queued} · buzzing ${main.buzzing} · finished ${main.finished}`);
  const strip1 = await evaluate(STRIP_FITS);
  check(!strip1.overlap && strip1.fits, `Commands strip fits in one row without overlap (${strip1.w}px)`);
  check(main.proj === "acme-web-app" && main.cards >= 5, `acme-web-app active · ${main.cards} model cards`);
  check(main.groups === "claude,codex", `imported threads grouped by CLI (${main.groups})`);
  check(main.pills && main.schedTab, "composer + / Model / 🛡 Turbo pills visible · Scheduled stage tab present");
  check(await evaluate("document.querySelector('.dock-pane[data-active=bees]').dataset.orient") === "vertical", "Bees pane stays a vertical list (tall enough, no cut-off cards)");
  const charts1 = await evaluate(PANE_FITS("charts", "#wkChart, #fhChart, #fhChart .hb-row, #fhChart > *"));
  check(charts1.n >= 3 && charts1.out.length === 0, `LIVE WEEKLY + LIVE 5-HOUR charts fully visible (${charts1.n} chart parts inside the pane${charts1.out.length ? `; cropped: ${charts1.out.join(", ")}` : ""})`);
  // v1.2.6+ lists every direct model (7 cards; the pane scrolls): the first row of 3 cards must be fully visible
  const models1 = await evaluate(PANE_FITS("models", ".mcard:nth-child(-n+3)", { right: false }));
  check(models1.n === 3 && models1.out.length === 0, `first row of model cards not cropped (${models1.n} cards${models1.out.length ? `; cropped: ${models1.out.join(", ")}` : ""})`);
  const proto1 = await evaluate(PANE_FITS("protocol", "button", { right: false }));
  check(proto1.n >= 5 && proto1.out.length === 0, `Protocol & Wave buttons not cropped (${proto1.n} buttons${proto1.out.length ? `; cropped: ${proto1.out.join(", ")}` : ""})`);
  await waitFor("/^\\d+%$/.test(document.querySelector('#btnContext .ctx-pill-pct')?.textContent || '')", 6000);
  const ctxPill = await evaluate(`(() => { const b = document.querySelector('#btnContext'); const r = b.getBoundingClientRect(); const box = document.querySelector('#composerBox').getBoundingClientRect();
    return { text: b.textContent.trim(), tip: b.dataset.tip, inBox: r.height > 0 && r.top >= box.top && r.bottom <= box.bottom && r.right <= box.right }; })()`);
  check(ctxPill.inBox && /^\d+%$/.test(ctxPill.text) && ctxPill.tip === "Context window usage & auto-compact", `Context pill "${ctxPill.text}" inside the composer controls`);
  // v1.2.7: rich Codex chat (pasted screenshot -> chart -> "Created 3 files") scrolled into view + slim chrome
  await waitFor("(() => { const f = document.querySelector('#chatList iframe.viz-frame'); return f && parseInt(f.style.height, 10) > 150; })()", 15000);
  await sleep(900);
  await evaluate("(() => { const s = document.querySelector('#chatScroll'); const img = document.querySelector('#chatList .msg.user .att-tiles img'); s.scrollTop += img.getBoundingClientRect().top - s.getBoundingClientRect().top - 10; return true; })()");
  await sleep(600);
  const rich1 = await evaluate(`(() => {
    const r = (el) => el?.getBoundingClientRect(); const sc = r(document.querySelector('#chatScroll'));
    const img = document.querySelector('#chatList .msg.user .att-tiles img'); const frame = document.querySelector('#chatList iframe.viz-frame'); const card = document.querySelector('#chatList .fc-card');
    const pops = [...document.querySelectorAll('#dock .dock-head .dock-act[data-popout]')].filter((b) => b.getBoundingClientRect().height > 0);
    const nb = document.querySelector('#addThread'); const list = document.querySelector('#threadList');
    return { img: !!img && img.complete && img.naturalWidth > 0 && r(img).top >= sc.top - 1, frame: !!frame && r(frame).bottom <= sc.bottom + 1, cardHead: card?.querySelector('.fc-head')?.textContent,
      cardIn: !!card && r(card).top < sc.bottom, pops: pops.length, popMax: Math.max(0, ...pops.map((b) => Math.round(b.getBoundingClientRect().height))),
      newChat: !!nb && nb.textContent.replace(/\\s+/g, '') === '+Newchat' && r(nb).height > 0 && r(nb).bottom <= r(list).top + 1,
      nb: nb ? [nb.textContent, Math.round(r(nb).bottom), Math.round(r(list).top)] : null };
  })()`);
  check(rich1.img && rich1.frame && rich1.cardHead === "Created 3 files" && rich1.cardIn, `rich Codex chat in view: pasted screenshot + inline chart + "${rich1.cardHead}" card`);
  check(rich1.pops >= 3 && rich1.popMax <= 22, `borderless slim pane headers with a small inline ↗ (${rich1.pops} pop-out buttons, <= ${rich1.popMax}px)`);
  check(rich1.newChat, `pinned "+ New chat" row above the scrolling thread list ${JSON.stringify(rich1.nb)}`);
  await park(); await sleep(300);
  await shot("01-main-workspace.png");
  await evaluate(`localStorage.setItem("hmd_thread", ${JSON.stringify(demo.threadId)}); true`);

  // v1.2.1 Scheduled stage tab: 2 synthetic tasks + 6 starter templates (checked, not part of the 6 PNGs)
  await evaluate("document.querySelector('#tabs .tab[data-tab=scheduled]').click(); true");
  await waitFor("document.querySelectorAll('#view-scheduled .sched-item').length === 2", 6000);
  const sch = await evaluate(`(() => ({ tpl: document.querySelectorAll('#view-scheduled .sched-tpl').length, head: document.querySelector('#view-scheduled .sched-empty h2')?.textContent }))()`);
  check(sch.tpl === 6 && sch.head === "Schedule a task", `Scheduled panel: 2 tasks · ${sch.tpl} starter templates`);
  await evaluate("document.querySelector('#view-scheduled .sched-item').click(); true");
  await waitFor("!!document.querySelector('#view-scheduled .sched-detail [data-act=run]')", 4000);
  await evaluate("document.querySelector('#tabs .tab[data-tab=chat]').click(); true");
  await sleep(300);

  // ---- 02 Minimal usage + hover tooltip + narrow right rail (icon-only collapse)
  await relayout(() => ({ active: "Minimalist Gen 1", profiles: { "Minimalist Gen 1": narrowTree() } }));
  await evaluate("document.querySelector('#uToggle').click(); true");
  await waitFor("document.querySelector('#usage').dataset.mode === 'minimal'", 4000);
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
  check(chips2.inHead && chips2.n >= 5 && chips2.pct === chips2.n && !chips2.clipped, `narrow LIVE USAGE header: ${chips2.n} compact % dots, icon-only toggle, nothing clipped (${JSON.stringify(chips2)})`);
  const strip2 = await evaluate(STRIP_FITS);
  check(!strip2.overlap && strip2.fits, `Commands strip fits in one row without overlap (${strip2.w}px)`);
  check(await evaluate("document.querySelector('.dock-pane[data-active=bees]').dataset.orient") === "vertical", "narrow Bees pane stays a vertical list (no cut-off cards)");
  check(narrow.btns >= 5 && narrow.lbls === 0 && narrow.clipped.length === 0, `Protocol & Wave: ${narrow.btns} icon-only buttons, 0 visible labels, 0 clipped${narrow.clipped.length ? ` (${narrow.clipped.join(", ")})` : ""}`);
  const marker = await center("#uTrackWk .u-marker[data-pid=gclaude]") || await center("#uTrackWk .u-marker");
  check(Boolean(marker), "Minimal weekly track has provider markers");
  if (marker) { await mouse(marker.x - 30, marker.y - 40); await sleep(60); await mouse(marker.x, marker.y); }
  await sleep(250);
  const tip = await evaluate(`(() => { const t = document.querySelector('#uTip'); const root = t.parentElement.closest('.dock-pane').getBoundingClientRect(); const r = t.getBoundingClientRect();
    return { shown: !t.hidden, text: t.textContent, inside: r.left >= root.left - 1 && r.right <= root.right + 1 }; })()`);
  check(tip.shown && /pace/.test(tip.text) && tip.inside, `instant hover tooltip inside the panel: "${tip.text}"`);
  await shot("02-minimal-usage-narrow.png");

  // ---- 03 custom profile with horizontal edge strips + hex grid surface + accent divider
  await park();
  await evaluate("document.querySelector('#usage').dataset.mode === 'minimal' && document.querySelector('#uToggle').click(); true");
  await relayout((l) => ({ active: EDGE_PROFILE, profiles: { [EDGE_PROFILE]: edgeTree() }, aspectProfiles: { ...l.aspectProfiles, standard_16_9: EDGE_PROFILE } }));
  await evaluate("window.__hmd.setAppearance({ surface: 'pattern', pattern: 'hex', dividerColor: '#8ab4f8', dividerWidth: 2, panelAlpha: 88, panelBlur: 6, bgDim: 0 }); true");
  await sleep(1200);
  const orient = await evaluate("['projects', 'metrics', 'threads', 'protocol'].map((id) => { const p = document.querySelector('.dock-pane[data-active=' + id + ']'); return id + ':' + (p?.dataset.orient || 'none'); })");
  check(await evaluate("window.__hmd.layout().active") === EDGE_PROFILE, `custom layout profile '${EDGE_PROFILE}' active`);
  check(orient.every((o) => o.endsWith(":horizontal")), `wide + short edge docks switch to horizontal strip mode (${orient.join(", ")})`);
  check(await evaluate("document.body.dataset.surface === 'pattern' && document.body.dataset.pattern === 'hex'"), "hex grid surface + accent divider applied");
  const threads3 = await evaluate(PANE_FITS("threads", "li, button"));
  check(threads3.n >= 6 && threads3.out.length === 0, `horizontal Threads strip: all ${threads3.n} rows / buttons visible${threads3.out.length ? ` (cropped: ${threads3.out.join(", ")})` : ""}`);
  await park(); await sleep(300);
  await shot("03-horizontal-dock-custom.png");

  // ---- 04 Settings › Extensions (synthetic skills / rules / masked MCP / theme plugin / bridge preview)
  await relayout((l) => ({ active: "Minimalist Gen 1", aspectProfiles: { ...l.aspectProfiles, standard_16_9: "Minimalist Gen 1" } }));
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("!!document.querySelector('.modal [data-content=extensions] .ext-pill') && document.querySelectorAll('.modal [data-content=extensions] .ext-row').length >= 4", 8000);
  await evaluate("document.querySelector('[data-content=extensions] [data-bridge=preview]').click(); true");
  await waitFor("document.querySelectorAll('[data-content=extensions] .ext-act').length > 0", 8000);
  await evaluate(`(() => { const b = document.querySelector('.set-body'); const el = document.querySelector('[data-content=extensions]'); b.scrollTop = el.offsetTop - 14; document.querySelectorAll('.set-nav [data-sec]').forEach((x) => x.classList.toggle('on', x.dataset.sec === 'extensions')); return true; })()`);
  await sleep(500);
  const extText = await evaluate("document.querySelector('[data-content=extensions]').textContent");
  check(["/code-review", "/test-writer", "/docs-polish", "AGENTS.md", "CLAUDE.md", "github-mcp", "postgres-readonly", "API_TOKEN=••••", "Graphite Glow Theme", "Cross-CLI Bridges", "Dry run"].every((w) => extText.includes(w)), "extensions panel shows synthetic skills, rules, masked MCP, theme plugin and bridge dry run");
  const extMissing = await visibleIn(".set-body", ["/code-review", "/test-writer", "/docs-polish", "AGENTS.md", "github-mcp", "postgres-readonly", "docs-search", "Add custom MCP server", "Graphite Glow Theme", "Cross-CLI Bridges", "Preview", "Apply Bridge"]);
  check(extMissing.length === 0, `skills, rules, MCP servers, theme plugin and bridge preview visible in one view${extMissing.length ? ` (missing: ${extMissing.join(", ")})` : ""}`);
  await park(); await sleep(200);
  await shot("04-extensions-bridges.png");
  await evaluate("document.querySelector('.set-close').click(); true");

  // ---- 05 ↓ Import modal (one chat already imported -> "Imported ✓")
  const flaky = chats.chats.find((c) => c.title.startsWith("Fix the flaky cart totals"));
  if (flaky) await apiCall("/api/import/chats", { items: [{ source: flaky.source, id: flaky.id }] });
  await evaluate("document.querySelector('#importThreads').click(); true");
  await waitFor("document.querySelectorAll('.import-modal .imp-row').length >= 7", 8000);
  const imp = await evaluate("(() => ({ rows: [...document.querySelectorAll('.import-modal .imp-row b')].map((b) => b.textContent), done: document.querySelectorAll('.import-modal .btn.done').length, src: [...new Set([...document.querySelectorAll('.import-modal .imp-row .ext-badge')].map((b) => b.textContent))] }))()");
  check(imp.rows.length === 7 && imp.src.length === 3 && imp.done === 2, `import modal: ${imp.rows.length} synthetic chats from ${imp.src.join(" / ")}, ${imp.done} already imported`);
  await evaluate("document.activeElement?.blur(); true");
  await park(); await sleep(200);
  await shot("05-chat-import-modal.png");
  await evaluate("document.querySelector('.import-modal [data-x]').click(); true");

  // ---- 06 Settings › Appearance: the 4 UI style presets (Codex / GPT + Claude Code new in v1.2.7), Claude Code applied live
  await evaluate("document.querySelector('#btnSettings').click(); true");
  await waitFor("document.querySelectorAll('.modal .style-card').length === 4", 6000);
  await evaluate("document.querySelector('.modal .style-card[data-style=claude]').click(); true");
  await waitFor("document.body.dataset.style === 'claude'", 4000);
  await evaluate(`(() => { const b = document.querySelector('.set-body'); const h = [...b.querySelectorAll('h3')].find((x) => x.textContent.startsWith('UI Style')); b.scrollTop = h.closest('.set-sec').offsetTop - 12; return true; })()`);
  await sleep(600);
  const styleMissing = await visibleIn(".set-body", ["UI Style", "Minimalist Gen 1 (Default)", "Command Center (Gen 2)", "Codex / GPT", "Claude Code", "Color Theme"]);
  check(styleMissing.length === 0, `4 UI style presets (incl. Codex / GPT + Claude Code) visible in one view${styleMissing.length ? ` (missing: ${styleMissing.join(", ")})` : ""}`);
  await park(); await sleep(200);
  await shot("06-visual-customizer.png");
  await evaluate("document.querySelector('.set-close').click(); true");

  // ---- 07 dynamic transparent splash (?preview=1: dark slate backdrop, silent, never navigates), high-res 2x frame
  await S("Emulation.setDeviceMetricsOverride", { width: 960, height: 620, deviceScaleFactor: 2, mobile: false });
  await S("Page.navigate", { url: `${demo.url}/splash.html?preview=1` });
  await waitFor("document.readyState === 'complete' && !!window.hivemindSplash && document.querySelector('#stage').classList.contains('in')", 10000);
  await sleep(3000); // glow pulse, drips, bees and the floor reflection are all running
  const sp = await evaluate(`(() => ({ img: document.querySelector('#hive').naturalWidth, fx: !!document.querySelector('#fx-canvas'), bees: !!document.querySelector('#bee-canvas'),
    stage: getComputedStyle(document.querySelector('#stage')).opacity, htmlBg: getComputedStyle(document.documentElement).backgroundColor }))()`);
  check(sp.img === 998 && sp.fx && sp.bees && Number(sp.stage) > 0.99 && sp.htmlBg === "rgba(0, 0, 0, 0)", `splash: 998 px alpha-cut hero, fx + bee canvases, transparent <html> (${JSON.stringify(sp)})`);
  await evaluate("window.hivemindSplash.burst(4); window.hivemindSplash.burst(13); window.hivemindSplash.burst(21); true"); // internal electric flashes
  await sleep(45);
  const html7 = await evaluate("document.documentElement.outerHTML"); const hit7 = leaks(html7);
  check(hit7.length === 0, `07-splash-screen.png: DOM privacy scan clean${hit7.length ? ` (${hit7.join(", ")})` : ""}`);
  const { data: splashPng } = await S("Page.captureScreenshot", { format: "png" });
  const f7 = path.join(outDir, "07-splash-screen.png"); fs.writeFileSync(f7, Buffer.from(splashPng, "base64"));
  results.push(f7); console.log(`screenshot ${path.relative(ROOT, f7)} (${Math.round(fs.statSync(f7).size / 1024)} KB)`);
  for (const extra of process.argv.slice(2).filter((a) => a.startsWith("--splash-copy=")).map((a) => a.slice(14))) { fs.copyFileSync(f7, extra); console.log(`copied splash frame -> ${extra}`); }
  await S("Emulation.setDeviceMetricsOverride", { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
} catch (e) {
  errors.push(`script: ${e.message}`);
} finally {
  await cleanup();
  clearTimeout(hardTimer);
}

if (demoDataDir) { if (fs.existsSync(demoDataDir)) errors.push("synthetic demo data folder was not removed"); else notes.push("ok   synthetic demo data folder removed"); }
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
