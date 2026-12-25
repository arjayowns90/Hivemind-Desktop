// v2.5.0 (PLG-01 / PLG-02) native CLI plugin adapters: dormant discovery, a 1.2 MiB BOM-prefixed `--available`
// payload, the local Claude directory cache join (claude_code surfaces only, review tiers, Unpinned), hostile id
// rejection + server-side target resolution, the nonzero-exit `shownCommand` -> `--accept-command` two-step flow, the
// `@builtin` split, Codex timeout fallback to local skills / config.toml, CLI_BUSY, and the disposable path-free cache.
// Every CLI call is an injected fake; every home / data folder is an os.tmpdir() folder. No real CLI ever runs.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createCliPlugins, validatePluginTarget, reviewTierOf, pinnedReview, shownCommandText, SHOWN_COMMAND_MAX_BYTES, sanitizeCacheForDisk, safeSkillFile, CACHE_FIELDS, isValidPluginTarget, parseLastJsonLine, parseInstalledList, stripBom, parseDirectoryCache, qualifyEntryName, listingReviewTier,
  CLI_PLUGINS_CACHE_FILE, MAX_CATALOG_LIMIT, LIST_TIMEOUT_MS, AVAILABLE_TIMEOUT_MS, LIST_MAX_BUFFER, AVAILABLE_MAX_BUFFER, MAX_SHELVES, SHELF_ITEMS,
} from "../server/cli_plugins.mjs";
import { createCliLock } from "../server/cli_lock.mjs";
import { BACKUP_DISPOSABLE, CLI_PLUGINS_CACHE_FILE as BACKUP_CACHE_FILE } from "../server/backup_sync.mjs";

const BOM = String.fromCharCode(0xfeff);
const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v250-plg-")));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ } });
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const ok = (v) => ({ ok: true, code: 0, stdout: typeof v === "string" ? v : JSON.stringify(v), stderr: "", error: null });
const fail = (stdout = "", error = "Command failed", code = 1) => ({ ok: false, code, stdout, stderr: "", error });
const SHA = "a".repeat(64);
const MKT = "anthropic-plugin-directory";

function fakeExec(handlers) {
  const calls = [];
  const fn = async (exe, args, opts) => {
    calls.push({ exe, args: [...args], opts });
    const key = args.join(" ");
    for (const [re, h] of handlers) if (re.test(key)) return typeof h === "function" ? h({ exe, args, opts, calls }) : h;
    return fail("", "unhandled");
  };
  fn.calls = calls;
  return fn;
}
const exeOf = (home, cli) => path.join(home, "Programs", `${cli}.exe`);
const resolver = (home, missing = []) => async (cli) => (missing.includes(cli) ? null : { path: exeOf(home, cli), version: "1.0.0" });

/** ~1.2 MiB `--available` payload with a UTF-8 BOM, plus directory listings for some of it. */
function bigAvailable(count = 4200) {
  const available = [];
  for (let i = 0; i < count; i++) {
    available.push({ pluginId: `plug-${i}@${MKT}`, name: `plug-${i}`, marketplaceName: MKT, description: `Plugin number ${i} ${"lorem ipsum ".repeat(18)}`, version: "1.0.0", source: { sha: i === 2 ? "b".repeat(40) : "c".repeat(40), repo: "https://github.com/your-org/plugins" }, components: { skills: ["s"] } });
  }
  return { installed: [], available };
}
function directoryCache() {
  return {
    listings: [
      { id: "plugin_01ANTH", display_name: "Official Reviewer", description: "code review assistant", surfaces: ["claude_code"], reviewTier: "anthropic", reviewed_commit: "c".repeat(40) },
      { id: "plugin_01PART", display_name: "Partner Git", description: "github pull request helper", surfaces: ["claude_code", "claude_ai"], reviewTier: "partner", reviewed_commit: "c".repeat(40) },
      { id: "plugin_01UNPIN", display_name: "Drifted", description: "deploy to cloud", surfaces: ["claude_code"], reviewTier: "anthropic", reviewed_commit: "d".repeat(40) },
      { id: "plugin_01WEB", display_name: "Web only", description: "not for Claude Code", surfaces: ["claude_ai"], reviewTier: "anthropic" },
      { id: "plugin_01GONE", display_name: "Listed but not available", description: "docs writer", surfaces: ["claude_code"], reviewTier: "partner" },
    ],
    entryNames: { plugin_01ANTH: `plug-0@${MKT}`, plugin_01PART: `plug-1@${MKT}`, plugin_01UNPIN: `plug-2@${MKT}`, plugin_01WEB: `plug-3@${MKT}`, plugin_01GONE: `ghost@${MKT}` },
  };
}
const claudeInstalled = (extra = []) => [
  { id: "code-review@builtin", name: "code-review", marketplace: "builtin", version: "1.0.0", enabled: true },
  { id: "pr-tools@builtin", name: "pr-tools", marketplace: "builtin", version: "1.0.0", enabled: false },
  { id: `mine@${MKT}`, name: "mine", marketplace: MKT, version: "2.0.0", enabled: true, installPath: "C:/somewhere/private" },
  ...extra,
];

function setup({ handlers = [], missing = [], lock = null, helpText = null } = {}) {
  const home = tmp("home"); const data = tmp("data");
  write(path.join(home, ".claude", "plugins", "plugin-directory-cache-v2.json"), JSON.stringify(directoryCache()));
  const exec = fakeExec(handlers);
  const events = []; let changed = 0;
  const cliLock = lock || createCliLock({ getWorkers: () => [], getRuns: () => [] });
  const cp = createCliPlugins({ homeDir: home, dataDir: data, resolveCli: resolver(home, missing), execHiddenAsync: exec, cliLock, extChanged: () => { changed++; }, emit: (t, d) => events.push([t, d]), helpText });
  return { cp, exec, home, data, events, cliLock, changed: () => changed };
}

describe("validation + parsing", () => {
  test("hostile plugin ids never validate", () => {
    for (const bad of ["-rf", "--accept-command", "../x", "a..b@m", "a b", "a;b", "a|b", "a&b", "a`b", "a$b", "a/b", "a\\b", "\\\\server\\share", "//server/share", "a\u0000b", "a\nb", "", "x".repeat(200), "plugin@-m", "@m", "a@b@c", "C:\\x"]) {
      assert.throws(() => validatePluginTarget(bad), /invalid plugin id/, JSON.stringify(bad));
      assert.equal(isValidPluginTarget(bad), false);
    }
    assert.equal(validatePluginTarget(`foo-bar_1.2@${MKT}`), `foo-bar_1.2@${MKT}`);
    assert.equal(validatePluginTarget("plain"), "plain");
  });

  test("BOM strip, last-JSON-line parsing and the @builtin split", () => {
    assert.equal(stripBom(`${BOM}{}`), "{}");
    assert.deepEqual(parseLastJsonLine(`Installing…\n${BOM}{"a":1}\nnot json\n{"b":2}\n`), { b: 2 });
    assert.equal(parseLastJsonLine("no json here"), null);
    const r = parseInstalledList(`${BOM}${JSON.stringify(claudeInstalled())}`, "claude");
    assert.deepEqual(r.builtin.map((p) => p.id), ["code-review@builtin", "pr-tools@builtin"]);
    assert.deepEqual(r.installed.map((p) => p.id), [`mine@${MKT}`]);
    assert.ok(!JSON.stringify(r).includes("somewhere"), "installPath (a local path) is never kept");
  });
});

describe("dormant, bounded discovery", () => {
  test("creating the engine and reading the instant snapshot never runs a CLI", async () => {
    const { cp, exec } = setup();
    const snap = await cp.installedSnapshot();
    assert.equal(exec.calls.length, 0);
    assert.deepEqual(Object.keys(snap.clis), ["claude", "agy", "codex"]);
    assert.equal(snap.clis.claude.status, "missing");
    await cp.shelves({});
    await cp.catalog({});
    assert.equal(exec.calls.length, 0, "shelves / catalog are served from snapshots only");
  });

  test("a 1.2 MiB BOM-prefixed --available payload parses; probes are bounded; directory listings join by entryNames", async () => {
    const avail = `${BOM}${JSON.stringify(bigAvailable())}`;
    assert.ok(Buffer.byteLength(avail) >= 1.2 * 1024 * 1024, `fixture is ${Buffer.byteLength(avail)} bytes`);
    const { cp, exec } = setup({ handlers: [[/^plugin list --available --json$/, ok(avail)], [/^plugin list --json$/, ok(`${BOM}${JSON.stringify(claudeInstalled())}`)]] });
    const r = await cp.refresh("claude", { available: true });
    assert.equal(r.ok, true);
    const list = exec.calls.find((c) => c.args.join(" ") === "plugin list --json");
    const av = exec.calls.find((c) => c.args.join(" ") === "plugin list --available --json");
    assert.deepEqual([list.opts.timeout, list.opts.maxBuffer], [LIST_TIMEOUT_MS, LIST_MAX_BUFFER]);
    assert.deepEqual([av.opts.timeout, av.opts.maxBuffer], [AVAILABLE_TIMEOUT_MS, AVAILABLE_MAX_BUFFER]);
    assert.equal(AVAILABLE_MAX_BUFFER, 16 * 1024 * 1024);
    assert.ok(exec.calls.every((c) => c.opts.windowsHide === true));
    const all = await cp.catalog({ cli: "claude", showUnreviewed: true, limit: 1000 });
    assert.equal(all.items.length, MAX_CATALOG_LIMIT, "limit clamped to 48");
    assert.equal(all.total, 4200 + 1, "every available entry + the details-only listing (claude_ai-only listing dropped)");
    const page2 = await cp.catalog({ cli: "claude", showUnreviewed: true, limit: 48, cursor: all.nextCursor });
    assert.equal(page2.items[0].catalogId !== all.items[0].catalogId, true, "cursor page-replace");
    const anth = (await cp.catalog({ cli: "claude", category: "anthropic" })).items;
    assert.deepEqual(anth.map((i) => [i.catalogId, i.pluginId, i.reviewTier]), [["plugin_01ANTH", `plug-0@${MKT}`, "anthropic"]]);
    const drifted = (await cp.catalog({ cli: "claude", q: "Drifted", showUnreviewed: true })).items[0];
    assert.equal(drifted.unpinned, true); assert.equal(drifted.reviewTier, "none", "a sha that differs from reviewed_commit loses its badge");
    const ghost = (await cp.catalog({ cli: "claude", q: "Listed but not", showUnreviewed: true })).items[0];
    assert.equal(ghost.installable, false); assert.equal(ghost.pluginId, null, "not in available -> details only");
    assert.equal((await cp.catalog({ cli: "claude", q: "x".repeat(500) })).total, 0, "q is clamped, never throws");
    // reviewed-only by default; at most 8 shelves of 6; "Your plugins" never lists @builtin
    const sh = await cp.shelves({ provider: "claude" });
    assert.ok(sh.shelves.length <= MAX_SHELVES && sh.shelves.every((s) => s.items.length <= SHELF_ITEMS));
    assert.deepEqual(sh.shelves.slice(0, 2).map((s) => s.title), ["Anthropic Official", "Partner Reviewed"]);
    assert.ok(sh.shelves.every((s) => s.items.every((i) => i.reviewTier !== "none")), "unreviewed hidden by default");
    assert.deepEqual(sh.yourPlugins.map((p) => p.id), [`mine@${MKT}`]);
    assert.ok(sh.counts.unreviewed > 4000);
    const shAll = await cp.shelves({ provider: "claude", showUnreviewed: true });
    assert.ok(shAll.shelves.length <= MAX_SHELVES && shAll.shelves.some((s) => s.items.some((i) => i.reviewTier === "none")));
  });

  test("agy probes run with AGY_CLI_DISABLE_AUTO_UPDATE=true for the child only and never ask for a remote catalog", async () => {
    const { cp, exec } = setup({ handlers: [[/^plugin list --json$/, ok([{ name: "agy-tool", version: "0.1.0", enabled: true }])]] });
    await cp.refresh("agy", { available: true });
    assert.deepEqual(exec.calls.map((c) => c.args.join(" ")), ["plugin list --json"]);
    assert.equal(exec.calls[0].opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.notEqual(process.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.deepEqual((await cp.installedSnapshot()).clis.agy.installed.map((p) => p.id), ["agy-tool"]);
  });

  test("probes are skipped while a mutation / update holds the CLI; single-flight; markStale after a CLI update", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { cp, exec, cliLock } = setup({ handlers: [[/^plugin list --json$/, async () => { await gate; return ok(claudeInstalled()); }]] });
    const held = cliLock.tryAcquire("claude", { op: "binary-update" });
    const skipped = await cp.refresh("claude");
    assert.equal(skipped.skipped, "locked"); assert.equal(exec.calls.length, 0);
    held.release();
    const a = cp.refresh("claude"); const b = cp.refresh("claude");
    release();
    await Promise.all([a, b]);
    assert.equal(exec.calls.length, 1, "single-flight per CLI");
    assert.equal(cp.status().claude.status, "fresh");
    assert.equal(cp.markStale("claude"), true);
    assert.equal(cp.status().claude.status, "stale");
  });

  test("Codex: timeout keeps the last good snapshot and falls back at once to ~/.codex/skills, .agents/skills and config.toml", async () => {
    let timeOut = false;
    const { cp, home } = setup({ handlers: [[/^plugin list --json$/, () => (timeOut ? fail("", "spawnSync codex ETIMEDOUT", null) : ok([{ id: "cx-plug", name: "cx-plug", version: "1.0.0" }]))]] });
    write(path.join(home, ".codex", "skills", "cx-skill", "SKILL.md"), "---\nname: cx-skill\ndescription: codex skill\n---\nbody\n");
    write(path.join(home, ".codex", "skills", ".system", "SKILL.md"), "---\nname: system\n---\n");
    write(path.join(home, ".codex", "config.toml"), `${BOM}model = "gpt"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n`);
    await cp.refresh("codex");
    timeOut = true;
    await cp.refresh("codex");
    const snap = await cp.installedSnapshot();
    assert.equal(snap.clis.codex.status, "timeout");
    assert.deepEqual(snap.clis.codex.installed.map((p) => p.id), ["cx-plug"], "last known-good kept");
    assert.deepEqual(snap.clis.codex.localSkills.map((s) => s.id), ["codex:cx-skill"]);
    assert.deepEqual(snap.clis.codex.localConnectors.map((c) => c.name), ["docs"]);
    const missing = setup({ missing: ["codex"] });
    write(path.join(missing.home, ".codex", "skills", "solo", "SKILL.md"), "---\nname: solo\n---\n");
    await missing.cp.refresh("codex");
    const s2 = await missing.cp.installedSnapshot();
    assert.equal(s2.clis.codex.status, "missing");
    assert.deepEqual(s2.clis.codex.localSkills.map((s) => s.name), ["solo"]);
  });

  test("cli_plugins_cache.json is disposable and stores no exePath, home path, env or token", async () => {
    assert.equal(CLI_PLUGINS_CACHE_FILE, "cli_plugins_cache.json");
    assert.equal(BACKUP_CACHE_FILE, CLI_PLUGINS_CACHE_FILE);
    assert.ok(BACKUP_DISPOSABLE.includes(CLI_PLUGINS_CACHE_FILE));
    const { cp, data, home } = setup({ handlers: [[/^plugin list --json$/, ok(claudeInstalled())], [/^plugin list --available --json$/, ok(bigAvailable(20))]] });
    await cp.refresh("claude", { available: true });
    const text = fs.readFileSync(path.join(data, CLI_PLUGINS_CACHE_FILE), "utf8");
    const j = JSON.parse(text);
    assert.equal(j.schema, 1);
    assert.equal(j.clis.claude.installed[0].id, `mine@${MKT}`);
    for (const bad of [exeOf(home, "claude"), home, "exePath", "installPath", "somewhere", "env", "token"]) assert.ok(!text.includes(bad), `cache must not contain ${bad}`);
    // a new engine (next launch) serves the cached snapshot as "stale" without probing
    const exec2 = fakeExec([]);
    const cp2 = createCliPlugins({ homeDir: home, dataDir: data, resolveCli: resolver(home), execHiddenAsync: exec2, cliLock: createCliLock() });
    const snap = await cp2.installedSnapshot();
    assert.equal(snap.clis.claude.status, "stale");
    assert.deepEqual(snap.clis.claude.builtin.map((p) => p.id), ["code-review@builtin", "pr-tools@builtin"]);
    assert.equal(exec2.calls.length, 0);
  });
});

describe("two-step mutations", () => {
  const ready = async (handlers, opts = {}) => {
    const ctx = setup({ handlers: [...handlers, [/^plugin list --available --json$/, ok(bigAvailable(10))]], ...opts });
    await ctx.cp.refresh("claude", { available: true });
    ctx.exec.calls.length = 0;
    return ctx;
  };

  test("server-side resolution: catalogId -> entryNames -> available pluginId; unresolved / hostile targets are refused", async () => {
    const { cp } = await ready([[/^plugin list --json$/, ok(claudeInstalled())]]);
    const plan = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01ANTH" });
    assert.equal(plan.target, `plug-0@${MKT}`, "never the plugin_01… listing id");
    assert.equal(plan.scope, "user"); assert.equal(plan.reviewTier, "anthropic"); assert.deepEqual(plan.warnings, []);
    const unrev = await cp.planMutation({ cli: "claude", action: "install", catalogId: `plug-7@${MKT}` });
    assert.match(unrev.warnings[0], /^Unreviewed/);
    const unpinned = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01UNPIN" });
    assert.ok(unpinned.warnings.some((w) => /^Unpinned/.test(w)));
    await assert.rejects(cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01GONE" }), (e) => e.status === 400 && e.installable === false);
    await assert.rejects(cp.planMutation({ cli: "claude", action: "install", catalogId: "--help" }), (e) => e.status === 400);
    await assert.rejects(cp.planMutation({ cli: "claude", action: "install", catalogId: "8d6f2c1e-0000-4000-8000-000000000000" }), (e) => e.status === 400);
    await assert.rejects(cp.planMutation({ cli: "claude", action: "uninstall", id: "not-installed@x" }), (e) => e.status === 404);
    await assert.rejects(cp.planMutation({ cli: "claude", action: "uninstall", id: "../../x" }), (e) => e.status === 400);
    await assert.rejects(cp.planMutation({ cli: "claude", action: "uninstall", id: "code-review@builtin" }), (e) => e.status === 400 && e.unsupported === true);
    assert.equal((await cp.planMutation({ cli: "claude", action: "disable", id: "code-review@builtin" })).target, "code-review@builtin", "built-ins toggle");
    for (const action of ["enable", "disable", "update"]) await assert.rejects(cp.planMutation({ cli: "codex", action, id: "x" }), (e) => e.status === 400 && e.unsupported === true);
    await assert.rejects(cp.planMutation({ cli: "agy", action: "update", id: "x" }), (e) => e.unsupported === true);
    await assert.rejects(cp.planMutation({ cli: "nope", action: "install" }), /unknown cli/);
  });

  test("nonzero-exit shownCommand -> needs_command_approval; only the server-held sha re-runs with --accept-command; then verified", async () => {
    let installed = claudeInstalled();
    let holderDuringInstall = null;
    const { cp, exec, cliLock, changed } = await ready([
      [/^plugin list --json$/, () => ok(installed)],
      [/^plugin install /, ({ args }) => {
        holderDuringInstall = cliLock.holder("claude");
        if (!args.includes("--accept-command")) return fail(`Resolving plug-0…\n${JSON.stringify({ ok: false, shownCommand: { command: "npx -y some-mcp-server", sha256: SHA } })}`, "Command failed: exit 3", 3);
        installed = [...installed, { id: `plug-0@${MKT}`, name: "plug-0", marketplace: MKT, version: "1.0.0", enabled: true }];
        return ok(`done\n${JSON.stringify({ ok: true })}`);
      }],
    ]);
    const plan = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01ANTH" });
    const first = await cp.applyMutation({ planToken: plan.planToken });
    assert.equal(first.status, "needs_command_approval"); assert.equal(first.ok, false);
    assert.deepEqual(first.command, { text: "npx -y some-mcp-server", sha256: SHA });
    assert.ok(first.acceptCommandToken && first.acceptCommandToken !== SHA);
    assert.deepEqual(exec.calls[0].args, ["plugin", "install", `plug-0@${MKT}`, "-s", "user", "--json"]);
    assert.ok(!exec.calls[0].args.includes("-y"));
    assert.equal(holderDuringInstall?.op, "plugin-mutation");
    assert.equal(cliLock.holder("claude"), null, "lock released while the user decides");
    await assert.rejects(cp.applyMutation({ planToken: plan.planToken }), (e) => e.status === 410, "plan token is single-use");
    const second = await cp.applyMutation({ acceptCommandToken: first.acceptCommandToken });
    const install2 = exec.calls.filter((c) => c.args[1] === "install")[1];
    assert.deepEqual(install2.args, ["plugin", "install", `plug-0@${MKT}`, "-s", "user", "--json", "--accept-command", SHA]);
    assert.equal(second.status, "verified"); assert.equal(second.ok, true);
    assert.equal(exec.calls.at(-1).args.join(" "), "plugin list --json", "re-probed after the mutation");
    assert.equal(changed(), 1, "extChanged() once after the real mutation");
    await assert.rejects(cp.applyMutation({ acceptCommandToken: first.acceptCommandToken }), (e) => e.status === 410, "accept token is single-use");
    assert.equal(cliLock.holder("claude"), null);
  });

  test("mutations fail fast with 409 CLI_BUSY while a bee uses the CLI; plans expire; uninstall is verified by re-probe", async () => {
    let busy = true; let t = 1_000;
    let installed = claudeInstalled();
    const lock = createCliLock({ getRuns: () => (busy ? [{ providerId: "claude:work" }] : []) });
    const home = tmp("home"); const data = tmp("data");
    write(path.join(home, ".claude", "plugins", "plugin-directory-cache-v2.json"), JSON.stringify(directoryCache()));
    const exec = fakeExec([[/^plugin list --json$/, () => ok(installed)], [/^plugin uninstall /, () => { installed = installed.filter((p) => p.id !== `mine@${MKT}`); return ok(""); }]]);
    const cp = createCliPlugins({ homeDir: home, dataDir: data, resolveCli: resolver(home), execHiddenAsync: exec, cliLock: lock, now: () => t });
    await cp.refresh("claude");
    const plan = await cp.planMutation({ cli: "claude", action: "uninstall", id: `mine@${MKT}` });
    await assert.rejects(cp.applyMutation({ planToken: plan.planToken }), (e) => e.status === 409 && e.code === "CLI_BUSY");
    assert.ok(!exec.calls.some((c) => c.args[1] === "uninstall"));
    busy = false;
    const expired = await cp.planMutation({ cli: "claude", action: "uninstall", id: `mine@${MKT}` });
    t += 5 * 60_000 + 1;
    await assert.rejects(cp.applyMutation({ planToken: expired.planToken }), (e) => e.status === 410);
    const fresh = await cp.planMutation({ cli: "claude", action: "uninstall", id: `mine@${MKT}` });
    const r = await cp.applyMutation({ planToken: fresh.planToken });
    assert.deepEqual(exec.calls.find((c) => c.args[1] === "uninstall").args, ["plugin", "uninstall", `mine@${MKT}`]);
    assert.equal(r.status, "verified");
  });

  test("Codex add uses --json only when `plugin --help` advertises it; agy + Add accepts only a GitHub URL or a canonical local folder", async () => {
    const ctx = setup({ helpText: { codex: "Usage: codex plugin <add|remove|list> [--json]", agy: "Usage: agy plugin <install|uninstall|enable|disable|list>" }, handlers: [
      [/^plugin list --available --json$/, ok({ available: [{ pluginId: "cx-tool@openai", name: "cx-tool", marketplaceName: "openai" }] })],
      [/^plugin list --json$/, ok([])],
      [/^plugin add /, ok("{}")],
      [/^plugin install /, ok("{}")],
    ] });
    await ctx.cp.refresh("codex", { available: true });
    const p = await ctx.cp.planMutation({ cli: "codex", action: "install", catalogId: "cx-tool@openai" });
    await ctx.cp.applyMutation({ planToken: p.planToken });
    assert.deepEqual(ctx.exec.calls.find((c) => c.args[1] === "add").args, ["plugin", "add", "cx-tool@openai", "--json"]);
    // agy sources
    const folder = tmp("agy-plugin");
    const plan = await ctx.cp.planMutation({ cli: "agy", action: "install", source: folder });
    assert.equal(plan.target, path.resolve(folder));
    assert.equal((await ctx.cp.planMutation({ cli: "agy", action: "install", source: "https://github.com/your-org/agy-plugin" })).target, "https://github.com/your-org/agy-plugin");
    for (const bad of ["\\\\server\\share\\plugin", "//server/share/plugin", "relative/folder", "-rf", path.parse(folder).root, path.join(folder, "missing"), "https://evil.example.com/x", "https://github.com/../x"]) {
      await assert.rejects(ctx.cp.planMutation({ cli: "agy", action: "install", source: bad }), (e) => e.status === 400, bad);
    }
    const link = path.join(tmp("links"), "via-link");
    let linked = false;
    try { fs.symlinkSync(folder, link, "junction"); linked = true; } catch { /* no symlink rights: skipped */ }
    if (linked) await assert.rejects(ctx.cp.planMutation({ cli: "agy", action: "install", source: link }), (e) => e.status === 400, "junctions / symlinks refused");
    await ctx.cp.applyMutation({ planToken: plan.planToken });
    const agyInstall = ctx.exec.calls.find((c) => c.args[1] === "install");
    assert.deepEqual(agyInstall.args, ["plugin", "install", path.resolve(folder)], "no --json when agy's help does not list it");
    assert.equal(agyInstall.opts.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  });
});

// Wave 3: the REAL `~/.claude/plugins/plugin-directory-cache-v2.json` structure (verified live): review state under
// `checks.review`, repo + reviewed commit under `source.repository`, version under `release`, and `entryNames` mapping
// a catalog id to a BARE slug while `plugin list --available --json` reports `<slug>@anthropic-plugin-directory`.
describe("real directory-cache schema (Wave 3)", () => {
  const realCache = () => ({
    listings: [
      { id: "plugin_01SUPER", name: "superpowers", description: "TDD, debugging and code review skills", surfaces: ["claude_code", "claude_ai"],
        checks: { review: { state: "done", by: { type: "anthropic" } } },
        source: { repository: { url: "https://github.com/your-org/superpowers", path: "plugins/superpowers", reviewed_commit: "c".repeat(40) } }, release: { version: "4.2.0" } },
      { id: "plugin_01PARTNER", name: "partner-git", description: "github pull request helper", surfaces: ["claude_code"],
        checks: { review: { state: "done", by: { type: "partner" } } }, source: { repository: { url: "https://github.com/your-org/pg", reviewed_commit: "c".repeat(40) } }, release: { version: "1.0.1" } },
      { id: "plugin_01NONE", name: "wild-west", description: "deploy anything", surfaces: ["claude_code"], reviewTier: "anthropic",
        checks: { review: { state: "none" } }, source: { repository: { url: "javascript:alert(1)" } } },
    ],
    entryNames: { plugin_01SUPER: "superpowers", plugin_01PARTNER: "partner-git", plugin_01NONE: "wild-west" },
  });
  const realAvailable = () => ({ installed: [], available: ["superpowers", "partner-git", "wild-west"].map((name) => ({
    pluginId: `${name}@${MKT}`, name, marketplaceName: MKT, description: `${name} plugin`, version: "9.9.9", source: { sha: "c".repeat(40) }, components: { skills: ["s"] },
  })) });

  test("parseDirectoryCache reads checks.review, source.repository and release.version (legacy fields only as fallback)", () => {
    const { listings, entryNames } = parseDirectoryCache(JSON.stringify(realCache()));
    const sp = listings.get("plugin_01SUPER");
    assert.equal(sp.reviewTier, "anthropic");
    assert.equal(sp.reviewedCommit, "c".repeat(40));
    assert.equal(sp.repoUrl, "https://github.com/your-org/superpowers");
    assert.equal(sp.repoPath, "plugins/superpowers");
    assert.equal(sp.version, "4.2.0");
    assert.equal(listings.get("plugin_01PARTNER").reviewTier, "partner");
    const none = listings.get("plugin_01NONE");
    assert.equal(none.reviewTier, "none", "checks.review.state === 'none' wins over a legacy reviewTier field");
    assert.equal(none.repoUrl, null, "only https repo URLs survive");
    assert.equal(entryNames.get("plugin_01SUPER"), "superpowers", "bare slug kept as-is in the parsed map");
    assert.equal(listingReviewTier({ reviewTier: "partner" }), "partner", "legacy flat field still works");
    assert.equal(listingReviewTier({ checks: { review: { state: "pending", by: { type: "anthropic" } } } }), "none");
  });

  test("qualifyEntryName resolves a bare slug to <slug>@anthropic-plugin-directory only when that id is available", () => {
    const has = (x) => x === `superpowers@${MKT}`;
    assert.equal(qualifyEntryName("superpowers", has), `superpowers@${MKT}`);
    assert.equal(qualifyEntryName("ghost", has), "ghost", "never invents an id that is not in the snapshot");
    assert.equal(qualifyEntryName(`superpowers@${MKT}`, has), `superpowers@${MKT}`);
    assert.equal(qualifyEntryName(null, has), null);
  });

  test("catalogItems + planMutation join bare-slug entryNames to the available pluginId (installable, reviewed, repo + version)", async () => {
    const home = tmp("home"); const data = tmp("data");
    write(path.join(home, ".claude", "plugins", "plugin-directory-cache-v2.json"), JSON.stringify(realCache()));
    const exec = fakeExec([[/^plugin list --json$/, ok([])], [/^plugin list --available --json$/, ok(BOM + JSON.stringify(realAvailable()))]]);
    const cp = createCliPlugins({ homeDir: home, dataDir: data, resolveCli: resolver(home), execHiddenAsync: exec, cliLock: createCliLock({ getWorkers: () => [], getRuns: () => [] }) });
    await cp.refresh("claude", { available: true });
    const all = (await cp.catalog({ cli: "claude", showUnreviewed: true, limit: 48 })).items;
    const sp = all.find((it) => it.catalogId === "plugin_01SUPER");
    assert.equal(sp.pluginId, `superpowers@${MKT}`);
    assert.equal(sp.installable, true);
    assert.equal(sp.reviewTier, "anthropic");
    assert.equal(sp.repoUrl, "https://github.com/your-org/superpowers");
    assert.equal(sp.reviewedCommit, "c".repeat(40));
    assert.equal(all.filter((it) => it.pluginId === `superpowers@${MKT}`).length, 1, "no duplicate un-joined available card");
    const shelves = await cp.shelves({ provider: "claude" });
    assert.equal(shelves.counts.anthropic, 1); assert.equal(shelves.counts.partner, 1); assert.equal(shelves.counts.unreviewed, 1);
    const plan = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01SUPER" });
    assert.equal(plan.target, `superpowers@${MKT}`, "argv gets the qualified available id, never the plugin_01… listing id");
    assert.deepEqual(plan.warnings, []);
    const wild = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01NONE" });
    assert.match(wild.warnings[0], /^Unreviewed/);
  });
});

describe("v2.5.0 sweep regressions (backend)", () => {
  const ready = async (handlers, opts = {}) => {
    const ctx = setup({ handlers: [...handlers, [/^plugin list --available --json$/, ok(bigAvailable(10))]], ...opts });
    await ctx.cp.refresh("claude", { available: true });
    ctx.exec.calls.length = 0;
    return ctx;
  };
  const shownFail = (shownCommand) => fail(`x\n${JSON.stringify({ ok: false, shownCommand })}`, "exit 3", 3);

  test("#1 a multi-line shownCommand keeps every newline (never truncated); missing / empty / >16 KiB is refused with no token", async () => {
    const multi = `set -e\r\nnpm i -g a\n\t${"x".repeat(3000)}\necho done`;
    assert.equal(shownCommandText(multi), multi);
    assert.equal(shownCommandText("a\u001b[31mb\u202ec"), "a\\u{001B}[31mb\\u{202E}c", "dangerous control / bidi chars become visible escapes");
    for (const bad of [undefined, "", "   ", 42, "y".repeat(SHOWN_COMMAND_MAX_BYTES + 1)]) assert.equal(shownCommandText(bad), null);
    let shown = { command: multi, sha256: SHA };
    const { cp } = await ready([[/^plugin list --json$/, ok(claudeInstalled())], [/^plugin install /, () => shownFail(shown)]]);
    const r = await cp.applyMutation({ planToken: (await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01ANTH" })).planToken });
    assert.equal(r.status, "needs_command_approval");
    assert.equal(r.command.text, multi, "complete verbatim text");
    for (const bad of [{ sha256: SHA }, { command: "", sha256: SHA }, { command: "z".repeat(SHOWN_COMMAND_MAX_BYTES + 10), sha256: SHA }]) {
      shown = bad;
      const x = await cp.applyMutation({ planToken: (await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01ANTH" })).planToken });
      assert.equal(x.status, "failed"); assert.equal(x.acceptCommandToken, undefined, "never an approval token without the full text");
    }
  });

  test("#2 exact review-tier allowlist; a reviewed listing with a missing published sha is unpinned", () => {
    assert.deepEqual(["anthropic", "Official", "partner", "unofficial", "unreviewed", "verified", "reviewed", "first-party", "anthropic-ish", "", null].map(reviewTierOf),
      ["anthropic", "anthropic", "partner", "none", "none", "none", "none", "none", "none", "none", "none"]);
    const l = { reviewTier: "anthropic", reviewedCommit: "c".repeat(40) };
    assert.deepEqual(pinnedReview(l, { sha: "c".repeat(40) }), { reviewTier: "anthropic", unpinned: false });
    assert.deepEqual(pinnedReview(l, { sha: null }), { reviewTier: "none", unpinned: true });
    assert.deepEqual(pinnedReview(l, { sha: "d".repeat(40) }), { reviewTier: "none", unpinned: true });
    assert.deepEqual(pinnedReview(l, null), { reviewTier: "anthropic", unpinned: false }, "details-only listing keeps its listed tier");
  });

  test("#3 a catalog change between plan and apply (or between approval and --accept-command) answers 409 before spawning", async () => {
    let installed = claudeInstalled();
    const { cp, exec, home } = await ready([[/^plugin list --json$/, () => ok(installed)], [/^plugin install /, ({ args }) => (args.includes("--accept-command") ? ok("{}") : shownFail({ command: "echo hi", sha256: SHA }))]]);
    const dirFile = path.join(home, ".claude", "plugins", "plugin-directory-cache-v2.json");
    const plan = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01ANTH" });
    const first = await cp.applyMutation({ planToken: plan.planToken });
    assert.equal(first.status, "needs_command_approval");
    // the listing's repo changes while the user reads the command
    const dc = directoryCache(); dc.listings[0].repoUrl = "https://github.com/your-org/repo";
    fs.writeFileSync(dirFile, JSON.stringify(dc)); fs.utimesSync(dirFile, new Date(), new Date(Date.now() + 5000));
    await assert.rejects(cp.applyMutation({ acceptCommandToken: first.acceptCommandToken }), (e) => e.status === 409);
    assert.ok(!exec.calls.some((c) => c.args.includes("--accept-command")), "the retry never spawned");
    // a plan made before a catalog refresh is refused too
    const plan2 = await cp.planMutation({ cli: "claude", action: "install", catalogId: "plugin_01ANTH" });
    await cp.refresh("claude", { available: true });
    const before = exec.calls.filter((c) => c.args[1] === "install").length;
    await assert.rejects(cp.applyMutation({ planToken: plan2.planToken }), (e) => e.status === 409);
    assert.equal(exec.calls.filter((c) => c.args[1] === "install").length, before);
    const src = fs.readFileSync(new URL("../server/cli_plugins.mjs", import.meta.url), "utf8");
    assert.match(src, /await revalidatePlan\(plan\);\n\s+const argv = mutationArgv\(/, "revalidated under the lock right before spawning");
  });

  test("#18 a slow probe that started before an uninstall never resurrects the removed plugin", async () => {
    let installed = claudeInstalled(); let release; let slow = false;
    const gate = new Promise((r) => { release = r; });
    const { cp } = await ready([
      [/^plugin list --json$/, async () => { if (slow) { slow = false; const snap = installed; await gate; return ok(snap); } return ok(installed); }],
      [/^plugin uninstall /, () => { installed = installed.filter((p) => p.id !== `mine@${MKT}`); return ok(""); }],
    ]);
    slow = true;
    const probe = cp.refresh("claude"); // captures the pre-uninstall list, then stalls
    await new Promise((r) => setImmediate(r));
    const plan = await cp.planMutation({ cli: "claude", action: "uninstall", id: `mine@${MKT}` });
    const r = await cp.applyMutation({ planToken: plan.planToken });
    assert.equal(r.status, "verified");
    release();
    const pr = await probe;
    assert.equal(pr.discarded, true);
    assert.ok(!(await cp.installedSnapshot()).clis.claude.installed.some((p) => p.id === `mine@${MKT}`), "stale probe discarded");
  });

  test("#22 the disk cache keeps only the bounded allowlisted fields (no description / keywords / scope / repo)", () => {
    const st = { claude: { probedAt: 1, installed: [{ id: "a@m", name: "a", marketplace: "m", version: "1", enabled: true, scope: ["C:", "Users", "x"].join("/"), description: "secret C:/path sk-abc" }], builtin: [], available: [{ pluginId: "b@m", name: "b", marketplace: "m", version: "2", sha: "c".repeat(40), description: ["D:", "leak"].join("/"), keywords: ["k"], repo: "https://x", components: { skills: 1 } }] } };
    const out = sanitizeCacheForDisk(st, 5);
    const text = JSON.stringify(out);
    for (const bad of ["secret", "leak", "C:/", "keywords", "scope", "repo", "description", "components"]) assert.ok(!text.includes(bad), bad);
    for (const rec of [...out.clis.claude.installed, ...out.clis.claude.available]) for (const k of Object.keys(rec)) assert.ok(CACHE_FIELDS.includes(k), k);
  });

  test("#29 the local Claude directory renders before `available` is probed (details-only, reviewed shelves, zero CLI calls)", async () => {
    const { cp, exec } = setup();
    const sh = await cp.shelves({ provider: "claude" });
    assert.equal(exec.calls.length, 0);
    assert.deepEqual(sh.shelves.slice(0, 2).map((s) => s.title), ["Anthropic Official", "Partner Reviewed"]);
    assert.ok(sh.shelves.every((s) => s.items.every((i) => i.installable === false)), "details-only until available finishes");
  });

  test("#24 server shelves + Your plugins share one MAX_CATALOG_LIMIT card budget", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}@${MKT}`, name: `u${i}`, marketplace: MKT, version: "1", enabled: true }));
    const { cp } = await ready([[/^plugin list --json$/, ok(claudeInstalled(many))]]);
    const sh = await cp.shelves({ provider: "claude", showUnreviewed: true });
    const n = sh.yourPlugins.length + sh.shelves.reduce((k, s) => k + s.items.length, 0);
    assert.ok(n <= MAX_CATALOG_LIMIT, `${n} cards`);
    assert.equal(sh.yourPlugins.length, SHELF_ITEMS); assert.equal(sh.yourPluginsTotal, 21);
  });

  test("#7 Codex skill discovery rejects symlinked / junctioned skill folders and SKILL.md files", () => {
    const root = tmp("skills-root"); const outside = tmp("outside");
    write(path.join(root, "real", "SKILL.md"), "---\nname: real\n---\n");
    write(path.join(outside, "evil", "SKILL.md"), "---\nname: evil\n---\n");
    const rootReal = fs.realpathSync.native(root);
    assert.ok(safeSkillFile(rootReal, path.join(root, "real")));
    let linked = false;
    try { fs.symlinkSync(path.join(outside, "evil"), path.join(root, "evil"), "junction"); linked = true; } catch { /* no link rights */ }
    if (linked) assert.equal(safeSkillFile(rootReal, path.join(root, "evil")), null, "junction refused");
    assert.equal(safeSkillFile(rootReal, path.join(outside, "evil")), null, "outside the root refused");
  });
});
