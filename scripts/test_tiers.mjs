// v2.4.5 test tiers. `npm test` (package.json scripts.test) stays the ONE registry of every suite; this script splits
// that exact list into three disjoint tiers by what each file really does, so no suite can fall between tiers:
//   browser      - launches headless Chrome / Edge (findBrowser() / openCdpPage()); always --test-concurrency=1 so the
//                  image-row / CDP suites never race each other
//   integration  - real HTTP / peer-sync / remote-gateway listeners (create*Server(), .listen()), SQLite, StateStore /
//                  Orchestrator on disk, child processes
//   fast         - guards, static source checks and pure unit tests
// Usage: node scripts/test_tiers.mjs <fast|integration|browser|all> [--list]   |   node scripts/test_tiers.mjs --check
// `all` (npm run test:all) is the safe full-suite runner: one guard gate, then fast, integration and the serial browser
// tier, each started through spawnSync() with an argument ARRAY (no cmd.exe, so no 8,191-character command-line limit
// however many suites are registered); it runs every tier and exits non-zero when any tier failed.
// Every run first fails on any tests/*.test.mjs missing from scripts.test (or a registered file that does not exist),
// then gates on node scripts/run_guards.mjs (WRK-09) before running the tier.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runGuardsGate } from "./run_guards.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TIERS = Object.freeze(["fast", "integration", "browser"]);
/** Every CLI mode: one tier, or `all` (every tier in TIERS order after a single guard gate). */
export const RUN_MODES = Object.freeze([...TIERS, "all"]);
export const BROWSER_TEST_RE = /\bfindBrowser\s*\(|\bopenCdpPage\s*\(/;
export const INTEGRATION_TEST_RE = /\bcreate[A-Za-z]*Server\s*\(|\.listen\s*\(|\bstartServer\s*\(|\bstartDemo\s*\(|["']node:sqlite["']|\bnew StateStore\s*\(|\bnew Orchestrator\s*\(|\bcreateServer\s*\(|\bspawn(?:Sync)?\s*\(|\bexecFile(?:Sync)?\s*\(|\bopenDatabase\s*\(/;

/** The test files registered in package.json scripts.test, in their registered order. */
export function registeredTests(root = REPO_ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  return String(pkg.scripts?.test || "").split(/\s+/).filter((a) => /^tests\/[^\s]+\.test\.mjs$/.test(a));
}

/** { unregistered, missing }: tests/*.test.mjs not in scripts.test, and registered files that do not exist. */
export function registrationProblems(root = REPO_ROOT) {
  const reg = registeredTests(root);
  const set = new Set(reg);
  const onDisk = fs.readdirSync(path.join(root, "tests")).filter((f) => f.endsWith(".test.mjs")).map((f) => `tests/${f}`);
  return { unregistered: onDisk.filter((f) => !set.has(f)).sort(), missing: reg.filter((f) => !fs.existsSync(path.join(root, f))) };
}

/**
 * Guard suites always run in the fast tier: they only mention spawn() / StateStore as mutation fixtures, and they are
 * the regression net every tier must keep (WRK-04..WRK-09).
 */
export const FAST_TIER_PINNED = Object.freeze(["tests/guards_mutation.test.mjs", "tests/design_rule_resolver.test.mjs", "tests/v131_gpu_design_rules.test.mjs"]);

/**
 * v2.5.0: explicitly reviewed non-guard suites that construct a JSON-mode StateStore / Orchestrator in a temp dir with
 * in-memory fake runners (no SQLite, no listener, no child process), so they stay in the fast tier by name — never by
 * dodging INTEGRATION_TEST_RE with constructor tricks. A browser marker still wins.
 */
export const FAST_TIER_ALLOWLIST = Object.freeze(["tests/v250_extensions_reach.test.mjs"]);

/** Pure: the tier of one test file from its source text (pinned guard suites are always "fast"). */
export function classifyTest(src, file = "") {
  const rel = String(file).replace(/\\/g, "/");
  if (FAST_TIER_PINNED.includes(rel)) return "fast";
  const s = String(src || "");
  if (BROWSER_TEST_RE.test(s)) return "browser";
  if (FAST_TIER_ALLOWLIST.includes(rel)) return "fast";
  if (INTEGRATION_TEST_RE.test(s)) return "integration";
  return "fast";
}

/** { fast, integration, browser } - disjoint lists whose union is exactly registeredTests(). */
export function tierFiles(root = REPO_ROOT) {
  const out = { fast: [], integration: [], browser: [] };
  for (const f of registeredTests(root)) out[classifyTest(fs.readFileSync(path.join(root, f), "utf8"), f)].push(f);
  return out;
}

export function tierConcurrency(tier) {
  return tier === "browser" ? 1 : Math.max(2, Math.min(os.availableParallelism?.() || 4, 8));
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const tier = args.find((a) => !a.startsWith("--"));
  const { unregistered, missing } = registrationProblems();
  if (unregistered.length || missing.length) {
    for (const f of unregistered) console.error(`test tiers: ${f} is not registered in package.json scripts.test`);
    for (const f of missing) console.error(`test tiers: ${f} is registered in package.json scripts.test but does not exist`);
    process.exit(1);
  }
  const tiers = tierFiles();
  if (args.includes("--check")) {
    console.log(`test tiers OK: ${TIERS.map((t) => `${t} ${tiers[t].length}`).join(", ")} (${registeredTests().length} registered, 0 unregistered)`);
    process.exit(0);
  }
  if (!RUN_MODES.includes(tier)) { console.error(`usage: node scripts/test_tiers.mjs <${RUN_MODES.join("|")}> [--list] | --check`); process.exit(2); }
  const modeTiers = tier === "all" ? TIERS : [tier];
  if (args.includes("--list")) { console.log(modeTiers.flatMap((t) => tiers[t]).join("\n")); process.exit(0); }
  const gate = runGuardsGate({ label: `test:${tier}` });
  if (gate !== 0) process.exit(gate);
  // argument array straight to node (never a shell), so the full registered list never hits cmd.exe's length limit
  const runTier = (t) => {
    if (!tiers[t].length) return 0; // an empty tier must not fall back to node --test's default discovery
    const r = spawnSync(process.execPath, ["--test", `--test-concurrency=${tierConcurrency(t)}`, ...tiers[t]], { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true });
    return r.error ? 1 : (r.status ?? 1);
  };
  if (tier !== "all") process.exit(runTier(tier));
  const results = modeTiers.map((t) => {
    console.log(`\n=== test:all -> ${t} (${tiers[t].length} files, --test-concurrency=${tierConcurrency(t)}) ===`);
    return [t, runTier(t)];
  });
  console.log(`\ntest:all: ${results.map(([t, s]) => `${t} ${s === 0 ? "passed" : `FAILED (exit ${s})`}`).join(", ")}`);
  process.exit(results.some(([, s]) => s !== 0) ? 1 : 0);
}
