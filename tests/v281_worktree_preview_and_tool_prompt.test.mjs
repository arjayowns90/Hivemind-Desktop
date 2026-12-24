// v2.8.1: read-only previews of files inside <dataDir>/worktrees (and nothing else in the data folder), plus Queen Bee's
// one-click install question for a missing tool. Offline: temp folders only, no desktop launches.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { startServer } from "../server/index.mjs";
import { assertContainedReadableFile, resolveVizFile } from "../server/local_open.mjs";
import { SENSITIVE_FOLDER_SEGMENTS } from "../server/state_store.mjs";
import { QUEEN_FORMAT, parseQueenOutput } from "../server/orchestrator.mjs";
import { classifyLink } from "../web/render_utils.js";
import { classifyLinkTarget, linkClickAction } from "../web/link_click.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-wt281-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-bytes-for-test")]);
const put = (file, data = "x") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); return file; };

let seq = 0;
/** A data folder with private files next to one Studio worktree. */
function fixture() {
  const root = path.join(tmpRoot, `f${++seq}`);
  const dataDir = path.join(root, "data"); const worktreesDir = path.join(dataDir, "worktrees");
  const job = path.join(worktreesDir, "a1b2c3d4", "job_1");
  put(path.join(job, "art", "hero shot.png"), PNG); put(path.join(job, "README.md"), "# Hello"); put(path.join(job, "src", "main.gd"), "extends Node");
  put(path.join(job, "report.html"), "<h1>Report</h1>"); put(path.join(job, ".git"), "gitdir: C:/repo/.git/worktrees/job_1");
  put(path.join(dataDir, "backups", "b1", "state.json"), "{}"); put(path.join(dataDir, "backups", "b1", "shot.png"), PNG); put(path.join(dataDir, "browser_vault.bin"), "vault");
  put(path.join(dataDir, "worktrees-old", "x.txt"), "sibling with the same prefix");
  put(path.join(root, "outside", "private.txt"), "private"); put(path.join(root, "outside", "leak.png"), PNG); put(path.join(root, "outside", "leak.html"), "<p>leak</p>");
  return { root, dataDir, worktreesDir, job };
}
const statusOf = (fn) => { try { fn(); return 200; } catch (e) { return e.status || `unexpected: ${e.message}`; } };
/** Directory links work without special rights on Windows (junction). */
const linkDir = (target, link) => fs.symlinkSync(target, link, "junction");
/** File links need Developer Mode on Windows: false when they are not permitted. */
const linkFile = (target, link) => { try { fs.symlinkSync(target, link, "file"); return true; } catch (e) { if (e.code === "EPERM") return false; throw e; } };

const SECRETS = [
  ".env", ".env.local", ".ENV", ".envrc", "prod.env", "prod.env.local", "api.env.bak", "server.pem", "tls.key", "cert.pfx", "cert.p12", "putty.ppk", "release.jks", "id_rsa", "id_ed25519", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
  "credentials", "credentials.json", ".credentials.json", "secrets.yaml", "client_secret_123.json", "service-account.json", "auth.json", ".git/config", ".GIT/config", "vendor/lib/.git/config",
  ".hivemind/../.git/HEAD", ...SENSITIVE_FOLDER_SEGMENTS.map((s) => `${s}/config`),
];
const NOT_SECRETS = [".env.example", ".env.sample", "prod.env.example", ".gitignore", ".github/workflows/ci.yml", "src/environment.ts", "src/keyboard.js", "docs/secrets-guide.md", "src/auth.js", "tokens.css"];

describe("worktree containment (assertContainedReadableFile)", () => {
  test("images, Markdown and code inside a worktree resolve to their real path", () => {
    const f = fixture();
    // the caller's data-folder check still says "blocked" for everything in dataDir: only the carve-out may open worktrees
    const opts = { worktreesDir: f.worktreesDir, sensitiveCheck: () => true };
    for (const rel of ["art/hero shot.png", "README.md", "src/main.gd"]) assert.equal(assertContainedReadableFile(path.join(f.job, rel), opts), fs.realpathSync.native(path.join(f.job, rel)), rel);
    assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, "gone.png"), opts)), 404);
    assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, "README.md"), {})), 403, "off unless the caller passes worktreesDir");
  });

  test("links that leave worktrees/ are refused, also for files that do not exist", () => {
    const f = fixture(); const opts = { worktreesDir: f.worktreesDir };
    put(path.join(f.dataDir, "hivemind.db"), "db");
    linkDir(f.dataDir, path.join(f.job, "to-data")); linkDir(path.join(f.root, "outside"), path.join(f.job, "to-outside"));
    for (const rel of ["to-data/hivemind.db", "to-data/browser_vault.bin", "to-data/backups/b1/shot.png", "to-outside/private.txt", "to-outside/leak.png", "to-outside/missing.txt"]) {
      assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, rel), opts)), 403, rel);
    }
    if (linkFile(path.join(f.dataDir, "hivemind.db"), path.join(f.job, "notes.txt"))) assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, "notes.txt"), opts)), 403, "file symlink");
    // a link that stays inside worktrees/ but hides a secret folder behind a harmless name
    put(path.join(f.job, ".ssh", "known.txt"), "k"); linkDir(path.join(f.job, ".ssh"), path.join(f.job, "docs"));
    assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, "docs", "known.txt"), opts)), 403, "secret behind a link");
  });

  test("secrets and .git stay blocked in every spelling, look-alikes stay readable", () => {
    const f = fixture(); const opts = { worktreesDir: f.worktreesDir };
    const base = path.join(f.worktreesDir, "a1b2c3d4", "job_2");
    for (const rel of SECRETS) { const p = put(path.join(base, `s${++seq}`, rel), "s"); assert.equal(statusOf(() => assertContainedReadableFile(p, opts)), 403, rel); }
    for (const rel of NOT_SECRETS) { const p = put(path.join(base, `n${++seq}`, rel), "n"); assert.equal(statusOf(() => assertContainedReadableFile(p, opts)), 200, rel); }
    assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, ".git"), opts)), 403, "the .git pointer file of a worktree");
  });

  test("hard links and folders are refused: a hard link has no target path to check", () => {
    const f = fixture(); const opts = { worktreesDir: f.worktreesDir };
    put(path.join(f.dataDir, "hivemind.db"), "db");
    for (const [src, name] of [[path.join(f.dataDir, "hivemind.db"), "notes.txt"], [path.join(f.root, "outside", "leak.png"), "leak.png"], [path.join(f.root, "outside", "leak.html"), "leak.html"]]) {
      const link = path.join(f.job, name); fs.linkSync(src, link);
      assert.equal(statusOf(() => assertContainedReadableFile(link, opts)), 403, name);
    }
    assert.equal(statusOf(() => resolveVizFile(path.join(f.job, "leak.html"), { roots: [], ...opts })), 403, "viz");
    assert.equal(statusOf(() => assertContainedReadableFile(path.join(f.job, "art"), opts)), 403, "a folder is not a readable file");
  });

  test("a worktrees folder that is itself a link is refused, by either path", () => {
    const f = fixture(); const outside = path.join(f.root, "outside");
    // outside the data folder, back into its private part, and the data folder itself
    for (const [target, rel] of [[outside, "private.txt"], [path.join(f.dataDir, "backups"), "b1/state.json"], [f.dataDir, "browser_vault.bin"]]) {
      const worktreesDir = path.join(f.dataDir, `wt-link${++seq}`); linkDir(target, worktreesDir);
      for (const base of [worktreesDir, target]) assert.equal(statusOf(() => assertContainedReadableFile(path.join(base, rel), { worktreesDir })), 403, path.join(base, rel));
    }
    const worktreesDir = path.join(f.dataDir, `wt-link${++seq}`); linkDir(outside, worktreesDir);
    assert.equal(statusOf(() => resolveVizFile(path.join(worktreesDir, "leak.html"), { roots: [], worktreesDir })), 403, "viz");
    // the data folder may be reached through a link (a moved AppData): only worktrees/ itself must be real
    const moved = path.join(f.root, "moved-data"); linkDir(f.dataDir, moved);
    assert.equal(statusOf(() => assertContainedReadableFile(path.join(moved, "worktrees", "a1b2c3d4", "job_1", "README.md"), { worktreesDir: path.join(moved, "worktrees") })), 200, "moved data folder");
  });

  test("HTML preview paths refuse a stream colon also without a drive letter", () => {
    for (const p of ["/a/b.txt:x.html", "C:/a/b.txt:x.html"]) assert.equal(statusOf(() => resolveVizFile(p, { roots: [], platform: "win32" })), 400, p);
  });

  test("HTML previews follow the same rules", () => {
    const f = fixture(); const opts = { roots: [], worktreesDir: f.worktreesDir };
    assert.equal(resolveVizFile(path.join(f.job, "report.html"), opts), fs.realpathSync.native(path.join(f.job, "report.html")));
    linkDir(path.join(f.root, "outside"), path.join(f.job, "out")); put(path.join(f.job, "sub", ".git", "x.html"), "x"); put(path.join(f.dataDir, "x.html"), "x");
    for (const p of [path.join(f.job, "out", "leak.html"), path.join(f.job, "sub", ".git", "x.html"), path.join(f.dataDir, "x.html"), `${f.worktreesDir}/../x.html`]) assert.equal(statusOf(() => resolveVizFile(p, opts)), 403, p);
    assert.equal(statusOf(() => resolveVizFile(path.join(f.job, "out", "leak.html"), { ...opts, roots: [path.join(f.root, "outside")] })), 403, "a worktree link never leaves worktrees/, even into another allowed folder");
  });
});

describe("worktree previews over HTTP", () => {
  test("side panel reads, Explorer and Default app work; the rest of the data folder stays 403", async (t) => {
    const f = fixture(); const opened = [];
    const app = await startServer({
      port: 0, dataDir: f.dataDir, swarmStatePath: path.join(f.root, "swarm.json"), homeDir: path.join(f.root, "home"), requireAuth: false,
      startScheduler: false, liveSyncOptions: false, workTimerOptions: false, discover: async () => ({ clis: {}, local: {}, providers: {} }),
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(f.root, "no-tel", k)])),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      openLocal: async (cmd) => { opened.push(cmd); return { ok: true }; },
    });
    t.after(() => app.close());
    const get = (kind, p) => fetch(`${app.url}/api/file/${kind}?${new URLSearchParams({ path: p })}`);
    const post = (route, body) => fetch(`${app.url}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // 200: exactly what a chat link sends, as a plain path and as a file:/// URL (with an encoded space)
    const shot = path.join(f.job, "art", "hero shot.png");
    const link = classifyLink(pathToFileURL(shot).href);
    assert.equal(link.kind, "image"); assert.equal(linkClickAction({}, classifyLinkTarget(link.kind, link.target)), "lightbox", "v2.8.4: images open in the full-window viewer by default");
    for (const p of [shot, pathToFileURL(shot).href, link.target]) {
      const r = await get("preview", p);
      assert.equal(r.status, 200, p); assert.equal(r.headers.get("content-type"), "image/png"); assert.deepEqual(Buffer.from(await r.arrayBuffer()), PNG);
    }
    const md = await get("content", path.join(f.job, "README.md")); assert.equal(md.status, 200); assert.equal((await md.json()).text, "# Hello");
    assert.equal((await get("content", pathToFileURL(path.join(f.job, "src", "main.gd")).href)).status, 200);
    const html = path.join(f.job, "report.html");
    const viz = (await (await post("/api/file/viz-urls", { paths: [html] })).json()).items[html];
    assert.equal(viz.ok, true, viz.error); assert.equal((await fetch(app.url + viz.url)).status, 200);

    // Explorer / Default app buttons
    for (const route of ["/api/open/explorer", "/api/open/default"]) assert.equal((await post(route, { path: link.target })).status, 200, route);
    assert.equal(opened.length, 2); assert.ok(opened.every((c) => c.args.join(" ").includes("job_1")));
    put(path.join(f.job, "run.bat"), "echo"); assert.equal((await post("/api/open/default", { path: path.join(f.job, "run.bat") })).status, 403, "scripts are still never opened");

    // 403: everything else in the data folder, traversal, links out, secrets
    linkDir(f.dataDir, path.join(f.job, "up")); put(path.join(f.job, ".env"), "KEY=1");
    const db = path.join(f.dataDir, "hivemind.db"); if (!fs.existsSync(db)) put(db, "db");
    const wt = f.worktreesDir.replace(/\\/g, "/");
    for (const p of [db, path.join(f.dataDir, "browser_vault.bin"), path.join(f.dataDir, "backups", "b1", "state.json"), path.join(f.dataDir, "worktrees-old", "x.txt"), `${wt}/../hivemind.db`, `${wt}/a1b2c3d4/job_1/../../../browser_vault.bin`,
      `${pathToFileURL(f.worktreesDir).href}/%2e%2e/hivemind.db`, path.join(f.job, "up", "hivemind.db"), path.join(f.job, ".env"), path.join(f.job, ".git")]) assert.equal((await get("content", p)).status, 403, p);
    for (const p of [path.join(f.dataDir, "backups", "b1", "shot.png"), path.join(f.job, "up", "backups", "b1", "shot.png")]) assert.equal((await get("preview", p)).status, 403, p);
  });
});

describe("Queen Bee asks before installing a missing tool", () => {
  // QUEEN_FORMAT is sent on every turn (fresh, resumed and wave review), so the rule is there when a wave finds the gap
  const rule = QUEEN_FORMAT.split("\n").find((l) => l.startsWith("Missing tool:")) || "";
  test("a missing engine / CLI becomes a one-click USER_QUESTIONS card", () => {
    for (const re of [/Godot/, /FFmpeg/, /Blender/, /SDK/, /USER_QUESTIONS/, /exact recommended version/, /Install <tool> <recommended version>/, /I'll install it myself/, /never (?:just|only) mention/i]) assert.match(rule, re);
  });
  test("nothing is downloaded or installed without the user's click", () => {
    assert.match(rule, /NEVER download or install software silently/); assert.match(rule, /only after the user (?:picks|clicks)/);
  });
  test("the card it describes parses, with no bees started", () => {
    const out = parseQueenOutput('REPLY_TO_USER:\nGodot is missing.\n\nDISPATCH_PLAN:\n```json\n[]\n```\n\nUSER_QUESTIONS:\n```json\n[{"question":"Install Godot 4.5.1?","multiSelect":false,"options":["(Recommended) Install Godot 4.5.1","I\'ll install it myself"]}]\n```');
    assert.deepEqual(out.dispatch, []); assert.equal(out.userQuestions[0].options.length, 2);
  });
});
