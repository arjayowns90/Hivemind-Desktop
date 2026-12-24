// Demo server with a clean, generic seed (Alex · atlas-web · nova-api · core-engine) for UI previews and
// screenshots. Uses a throwaway data folder, fake discovery + telemetry (no real CLI is ever launched for workers)
// and the real metrics sampler. Run: node scripts/demo_server.mjs [port]   (Ctrl+C stops it and deletes the data).
// The server's homeDir (skills / rules / MCP configs / bridges / CLI chat import) is ALWAYS a synthetic folder inside the
// throwaway data folder, so the demo never reads the host machine's real ~/.claude, ~/.codex or ~/.gemini.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";

const H = 3.6e6;
const WEEK = 168 * H;

const PROVIDERS = {
  gclaude: { id: "gclaude", label: "Google Claude · Opus 5.5 (agy)", runner: "agy", tier: "flagship", quotaGroup: "agy-3p", capabilities: ["code", "fix", "build", "test", "review", "read_heavy"], defaultPrio: "burn", model: "claude-opus-5-5" },
  claude: { id: "claude", label: "Claude CLI · Opus 5.5", runner: "claude", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "fix", "build", "test", "review", "read_heavy"], defaultPrio: "normal", model: "claude-opus-5-5" },
  fable: { id: "fable", label: "Queen Bee · Fable 5.2 High", runner: "claude", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "normal", model: "claude-fable-5-2" },
  codex: { id: "codex", label: "Codex CLI · Astra 6.3", runner: "codex", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "fix", "build", "test", "review"], defaultPrio: "normal", model: "gpt-6.3-astra" },
  gemini: { id: "gemini", label: "Google Gemini · Neon 4 (agy)", runner: "agy", tier: "flagship", quotaGroup: "agy-gemini", capabilities: ["code", "fix", "review", "read_heavy"], defaultPrio: "save", model: "gemini-4-neon" },
  qwen: { id: "qwen", label: "Qwen Code CLI", runner: "qwen", tier: "budget", quotaGroup: "qwen", capabilities: ["read_heavy", "web_research", "summarize", "code"], defaultPrio: "burn" },
  ollama: { id: "ollama", label: "Ollama (local)", runner: "local", tier: "local", quotaGroup: "local", capabilities: ["read_heavy", "summarize", "code"], defaultPrio: "burn", models: ["llama-demo:8b", "qwen-demo:7b"], model: "qwen-demo:7b", baseUrl: "http://127.0.0.1:11434", localKind: "ollama" },
  copilot: { id: "copilot", label: "GitHub Copilot CLI", runner: "copilot", tier: "mid", quotaGroup: "copilot", capabilities: ["code", "fix"], defaultPrio: "normal" },
};
for (const p of Object.values(PROVIDERS)) { p.available = p.id !== "copilot"; p.binPath = p.available && p.runner !== "local" ? "demo" : null; p.discovery = p.available ? "demo" : "not_found"; }

/** Fake "queen" for the demo: answers immediately, dispatches nothing (no real CLI is launched). */
function demoStartRun({ provider }) {
  const text = provider.id === "fable"
    ? "REPLY_TO_USER:\n- This is the demo server: no real CLI is launched.\n- Start the real server with `npm start` to talk to Queen Bee.\n\nDISPATCH_PLAN:\n```json\n[]\n```"
    : "demo worker output";
  return { runId: `demo_${Date.now().toString(36)}`, pid: null, promise: Promise.resolve({ ok: true, code: 0, text, steps: [], providerId: provider.id }) };
}

// Generic demo source files for the Diffs tab: a staged baseline + an unstaged edit -> a real `git diff`.
const demoBase = (name) => ({
  "src/session_verify.js": `// Session verification for ${name} (demo)
import { readToken } from "./tokens.js";

export function verifySession(req) {
  const token = readToken(req.headers["authorization"]);
  if (!token) return { ok: false, status: 401 };
  return { ok: true, userId: token.sub };
}
`,
  "web/badge.html": `<div class="badge">
  <span>Sessions</span>
</div>
`,
});
const demoEdit = (name) => ({
  "src/session_verify.js": `// Session verification for ${name} (demo)
import { readToken, isExpired } from "./tokens.js";

const MAX_SKEW_MS = 30000; // allow 30 s of clock skew
export function verifySession(req) {
  const token = readToken(req.headers["authorization"]);
  if (!token) return { ok: false, status: 401, reason: "missing token" };
  if (isExpired(token, MAX_SKEW_MS)) return { ok: false, status: 401, reason: "expired <session>" }; // refresh first
  return { ok: true, userId: token.sub, ttl: 3600 };
}
`,
  "web/badge.html": `<div class="badge" data-count="3">
  <span>Active "sessions": 3</span> <!-- live count -->
</div>
`,
});

/**
 * Throwaway demo repository in the demo's temp folder: `git init` + `git add` of a baseline (no commit, no user
 * identity, nothing outside the temp folder), then an unstaged edit, so the Diffs tab shows a real code diff.
 * Returns the folder, or null when git is not installed.
 */
function makeDemoRepo(dir, name) {
  const DEMO_BASE = demoBase(name); const DEMO_EDIT = demoEdit(name);
  const write = (files) => { for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); } };
  try {
    fs.mkdirSync(dir, { recursive: true });
    write(DEMO_BASE);
    const git = (...args) => execFileSync("git", ["-c", "init.defaultBranch=main", "-c", "core.autocrlf=false", ...args], { cwd: dir, stdio: "pipe", windowsHide: true, timeout: 15000 });
    git("init", "--quiet");
    git("add", "--", ...Object.keys(DEMO_BASE));
    write(DEMO_EDIT);
    return dir;
  } catch { return null; }
}

export const DEFAULT_DEMO_NAMES = Object.freeze({ user: "Alex", projects: Object.freeze(["atlas-web", "nova-api", "core-engine"]) });

/**
 * Start the demo. Options: port, metricsOptions, serverOptions (merged last), tmpRoot (parent folder of the throwaway
 * data folder; default os.tmpdir()), names ({ user, projects: [main, ...others] }).
 * Returns { app, url, dataDir, homeDir, projectDir, projectId, threadId, close }.
 */
export async function startDemo({ port = 0, metricsOptions = {}, serverOptions = {}, tmpRoot = os.tmpdir(), names = DEFAULT_DEMO_NAMES, claudeVersion = "" } = {}) {
  const N = { ...DEFAULT_DEMO_NAMES, ...names };
  const [mainName, ...otherNames] = N.projects?.length ? N.projects : DEFAULT_DEMO_NAMES.projects;
  // v1.2.26: projects live NEXT TO the data folder (a project inside Hivemind's own dataDir is refused by the store)
  const baseDir = fs.mkdtempSync(path.join(tmpRoot, "hmd-demo-"));
  const dataDir = path.join(baseDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const homeDir = path.join(baseDir, "home"); // synthetic, empty unless a caller seeds it
  fs.mkdirSync(homeDir, { recursive: true });
  const now = Date.now();
  const weekReset = now + 0.62 * WEEK; // ~Day 3 of 7 -> pace line at 38 %
  const fiveReset = now + 3 * H; // 2nd hour of the 5h window -> pace at 40 %
  const sec = (ms) => Math.round(ms / 1000);
  const rl = (weekly, five) => ({ at: sec(now), model: "", rate_limits: { seven_day: { used_percentage: weekly, resets_at: sec(weekReset) }, five_hour: { used_percentage: five, resets_at: sec(fiveReset) } } });
  fs.writeFileSync(path.join(dataDir, "rl-claude.json"), JSON.stringify({ ...rl(44, 12), model: "claude-opus-5-5" }));
  fs.writeFileSync(path.join(dataDir, "rl-fable.json"), JSON.stringify({ ...rl(38, 12), model: "claude-fable-5-2" }));
  fs.writeFileSync(path.join(dataDir, "rl-codex.json"), JSON.stringify({ at: sec(now), rate_limits: { secondary: { used_percentage: 38, resets_at: sec(weekReset) }, primary: { used_percentage: 18, resets_at: sec(fiveReset) } } }));
  const agy = { ok: true, at: now, buckets: {}, providers: {
    gclaude: { source: "agy", weeklyPct: 52, weeklyResetsAt: weekReset, fiveHPct: 21, fiveHResetsAt: fiveReset, at: now },
    gemini: { source: "agy", weeklyPct: 61, weeklyResetsAt: weekReset, fiveHPct: 9, fiveHResetsAt: fiveReset, at: now },
  } };

  const app = await startServer({
    port, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json"),
    runners: { ...runners, startRun: demoStartRun },
    discover: async () => ({ at: Date.now(), clis: { claude: { cli: "claude", found: true, path: "demo", ...(claudeVersion ? { version: claudeVersion } : {}) }, codex: { cli: "codex", found: true, path: "demo" }, agy: { cli: "agy", found: true, path: "demo" }, qwen: { cli: "qwen", found: true, path: "demo" }, copilot: { cli: "copilot", found: false } }, local: { ollama: { reachable: true, models: PROVIDERS.ollama.models } }, providers: PROVIDERS }),
    agyRunner: async () => agy,
    telemetryPaths: { claudeRl: path.join(dataDir, "rl-claude.json"), fableRl: path.join(dataDir, "rl-fable.json"), codexRl: path.join(dataDir, "rl-codex.json"), codexSessions: path.join(dataDir, "no-sessions"), ownClaudeRl: path.join(dataDir, "own-claude.json"), ownFableRl: path.join(dataDir, "own-fable.json"), browserUsage: path.join(dataDir, "browser-usage.json") },
    metricsOptions,
    localImageOptions: { allowHostDetect: false }, // v2.8.4: a demo never looks for this PC's own image generator
    homeDir,
    // generic demo hardware specs for screenshots (live RAM / CPU readings stay real)
    hardwareOptions: { probe: async () => ({ cpuModel: "Demo 16-Core CPU", cpuCores: 16, totalRamGb: Math.round(os.totalmem() / 1024 ** 3 * 10) / 10, gpuModel: "Demo GPU 16 GB", vramTotalGb: 16, platform: process.platform, detectedAt: Date.now() }) },
    ...serverOptions,
  });
  const { store } = app;

  // projects (the main one is a throwaway demo git repo, so the Diffs tab / git indicator show a real code diff)
  const mk = (n) => { const d = path.join(baseDir, "projects", n); fs.mkdirSync(d, { recursive: true }); return d; };
  const planned = path.join(mk("plans"), "planned.md");
  fs.writeFileSync(planned, `# ${mainName}\n\n` + "## Wave 3 — Billing\n- [x] Invoice export\n- [x] Tax rules\n\n## Wave 4 — Auth & Sync\n- [x] Session store\n- [x] Token rotation\n- [x] Refresh endpoint\n- [x] Device list\n- [ ] Verify session before refresh\n- [ ] Cache invalidation on logout\n");
  // (no git -> a plain empty folder: the demo never points a project at the real repository)
  const atlasPath = makeDemoRepo(path.join(baseDir, "projects", mainName), mainName) || mk(mainName);
  // v1.2.26: a plan file must live inside the project or one of its extra folders -> the plans folder is an extra folder
  const atlas = store.addProject({ name: mainName, path: atlasPath, extraFolders: [path.dirname(planned)], plannedPath: planned });
  for (const n of otherNames) store.addProject({ name: n, path: mk(n) });
  store.setActiveProject(atlas.id);
  // tourCompleted + onboarding.completed: neither the Welcome / Quick Tour nor the v1.3.18 First-Time Setup overlay
  // ever covers demo screenshots (a throwaway data folder loads as a fresh install -> onboarding.completed === false).
  store.updateSettings({ displayName: N.user, tourCompleted: true, onboarding: { completed: true, mode: "skip" } });
  store.setPriority({ order: ["gclaude", "claude", "fable", "codex", "gemini", "qwen", "ollama", "copilot"] });
  store.setPriority({ id: "gclaude", prio: "burn" });
  for (const id of ["claude", "fable", "codex"]) store.setPriority({ id, prio: "normal" });
  store.setPriority({ id: "gemini", prio: "save" });

  const t1 = store.addThread({ projectId: atlas.id, title: "Queen Bee — Auth Sync" });
  store.addThread({ projectId: atlas.id, title: "API Rate Limiter" });
  store.addThread({ projectId: atlas.id, title: "Cache Refactor" });
  const ago = (s) => Date.now() - s * 1000;
  store.upsertWorker({ id: "worker-token-audit", name: "worker-token-audit", threadId: t1.id, role: "worker", providerId: "qwen", effort: "medium", task: "Scan auth logs for refresh failures under load", status: "done", startedAt: ago(900), endedAt: ago(610), readOnly: true,
    output: "Found 214 refresh failures in 30 min; all hit the stale token branch in AuthMiddleware.",
    reviews: [
      { seat: "fable", score: 9, verdict: "approve", notes: "Root cause is well isolated; evidence matches the trace." },
      { seat: "codex", score: 8, verdict: "approve", notes: "Good sampling; add the p95 latency next time." },
      { seat: "gclaude", score: 7, verdict: "revise", notes: "Include the failing request ids for reproduction." },
    ],
    iterations: [{ title: "Scan started on Qwen Code", at: ago(900) }, { title: "Council review: 2 approve · 1 revise", at: ago(640) }, { title: "Revision accepted by Queen Bee", at: ago(610) }] });
  // v1.2.1 Bees panel: 6 finished bees (done / failed / stopped), 1 queued bee and the Queen's review — all synthetic.
  store.upsertWorker({ id: "worker-rate-limit", name: "worker-rate-limit", role: "worker", providerId: "codex", effort: "high", task: "Add sliding-window limiter to /v1/login", status: "done", startedAt: ago(5400), endedAt: ago(4700), output: "Sliding-window limiter (100 req / min per key) with Retry-After headers and 9 tests." });
  store.upsertWorker({ id: "worker-docs-pass", name: "worker-docs-pass", role: "worker", providerId: "ollama", effort: "low", task: "Draft refresh-flow notes for the README", status: "stopped", startedAt: ago(3000), endedAt: ago(2900) });
  store.upsertWorker({ id: "worker-test-suite", name: "worker-test-suite", role: "worker", providerId: "gemini", effort: "medium", task: "Extend the session test suite with clock-skew cases", status: "failed", startedAt: ago(2400), endedAt: ago(2160), error: "2 of 14 new tests failed: expiry boundary off by one second." });
  store.upsertWorker({ id: "worker-lint-sweep", name: "worker-lint-sweep", role: "worker", providerId: "claude", effort: "medium", task: "Fix lint warnings in the auth module", status: "done", startedAt: ago(1900), endedAt: ago(1740), output: "Cleared 23 lint warnings; no behavior changes." });
  store.upsertWorker({ id: "worker-i18n-keys", name: "worker-i18n-keys", role: "worker", providerId: "gclaude", effort: "low", task: "Add missing translation keys for the login screen", status: "done", startedAt: ago(1500), endedAt: ago(1395), output: "Added 12 translation keys across 4 locales." });
  store.upsertWorker({ id: "worker-cache-warm", name: "worker-cache-warm", role: "worker", providerId: "codex", effort: "medium", task: "Pre-warm the session cache after deploy", status: "queued", queuedAt: ago(40), waitReason: "Waiting for a free worker slot (2 / 2 in use)" });
  store.upsertWorker({ id: "queen-review-w4", name: "queen-review-w4", role: "queen", providerId: "fable", effort: "high", task: "Review Wave 4 diffs before sign-off", status: "working", startedAt: ago(38), readOnly: true });

  store.addMessage(t1.id, { role: "user", text: "Auth middleware drops session refresh under load. Check token verification and assign a bee." });
  store.addMessage(t1.id, { role: "queen", text: "- Isolate stale token check in AuthMiddleware before dispatch\n- Dispatch worker-auth-sync on Google Claude to patch SessionVerify.ts", meta: { providerId: "fable" } });
  store.upsertWorker({ id: "worker-auth-sync", name: "worker-auth-sync", threadId: t1.id, role: "worker", providerId: "gclaude", effort: "high", task: "Patch SessionVerify.ts to verify the session before token refresh", status: "working", startedAt: ago(102), readOnly: false,
    reviews: [{ seat: "fable", score: null, verdict: "pending", notes: "Waiting for the patch." }], iterations: [{ title: "Started on Google Claude", at: ago(102) }, { title: "Reading SessionVerify.ts", at: ago(80) }] });
  store.addMessage(t1.id, { role: "worker", text: "Reading SessionVerify.ts… Verifying session check\n```diff\n- oldTokenCheck()\n+ verifySession()\n```", meta: { workerId: "worker-auth-sync", providerId: "gclaude", ok: true } });
  store.upsertWorker({ id: "worker-cache-fix", name: "worker-cache-fix", threadId: null, role: "worker", providerId: "claude", effort: "medium", task: "Invalidate session cache on logout", status: "working", startedAt: ago(54), readOnly: false });

  // v1.2.1: 2 synthetic imported CLI chats (grouped by CLI in the Threads list) + 2 synthetic scheduled tasks.
  store.importThread({ projectId: atlas.id, title: "Login form validation", importedFrom: "codex", importedKey: "demo:codex:login-form", messages: [
    { role: "user", text: "Add client-side validation to the login form.", at: ago(86400) },
    { role: "assistant", text: "Added required / email-format checks and inline error text; 4 tests pass.", at: ago(86300) },
  ] });
  store.importThread({ projectId: atlas.id, title: "Refresh token rotation plan", importedFrom: "claude", importedKey: "demo:claude:token-rotation", messages: [
    { role: "user", text: "Outline a safe refresh-token rotation plan.", at: ago(172800) },
    { role: "assistant", text: "1. Issue a new refresh token per use. 2. Revoke the family on reuse. 3. Log rotation events.", at: ago(172700) },
  ] });
  app.scheduler.create({ title: "Daily Repo Digest", prompt: "Summarize yesterday's commits, open diffs, and next priorities every morning.", schedule: { kind: "daily", timeHHMM: "09:00" }, projectId: atlas.id, permissionMode: "readonly" });
  app.scheduler.create({ title: "Nightly Test Sweep", prompt: "Run the project test suite and flag regressions every night.", schedule: { kind: "daily", timeHHMM: "23:00" }, target: "/a", projectId: atlas.id, permissionMode: "review" });

  const close = async () => { await app.close(); try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch { /* best effort */ } };
  return { app, url: app.url, dataDir, homeDir, projectDir: atlasPath, projectId: atlas.id, threadId: t1.id, close };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const demo = await startDemo({ port: Number(process.argv[2] || 0) });
  console.log(`Hivemind demo server: ${demo.url}  (Ctrl+C to stop)`);
  const stop = async () => { await demo.close(); process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}
