#!/usr/bin/env node
// Permanent cross-language guard suite runner (docs/DESIGN_RULES.md). Auto-discovers tests/guards/*.guard.mjs, runs
// every guard against ONE shared read-once scan of the repo, prints a concise pass/fail summary with elapsed ms and
// exits non-zero on any failure. Budget: < 2 s.
//
//   node scripts/run_guards.mjs            all guards
//   node scripts/run_guards.mjs gpu audio  only guard files whose stem contains one of the words (doc_sync always runs)
//   node scripts/run_guards.mjs --json     machine-readable output
//
// Every gate (scripts/check.mjs, npm pretest / predesktop:build, tauri.conf.json beforeBuildCommand, CI and the
// publish path of scripts/publish_release.mjs) runs this file through runGuardsGate() or the plain command, so a
// guard failure physically blocks it (docs/DESIGN_RULES.md WRK-09, tests/guards/gates.guard.mjs).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createScanContext, REPO_ROOT } from "../tests/guards/_scan.mjs";

export const GUARDS_DIR = path.join(REPO_ROOT, "tests", "guards");
export const TIME_BUDGET_MS = 2000;

/** Guard files on disk: [{ stem, file }] sorted by name. */
export function discoverGuards(dir = GUARDS_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".guard.mjs")).sort().map((f) => ({ stem: f.slice(0, -".guard.mjs".length), file: path.join(dir, f) }));
}

/**
 * Run the suite. Returns { ok, results: [{ guard, rule, ok, detail, files? }], failures, guards, files, ms, scanMs }.
 * `only` = stem substrings to run (doc_sync is always included so documentation drift is never skipped).
 * `files` = optional Map<rel, text> replacing the disk scan (tests inject violations into a copy of the index).
 */
export async function runAllGuards({ root = REPO_ROOT, dir = GUARDS_DIR, only = [], files = null } = {}) {
  const t0 = performance.now();
  const ctx = createScanContext(root, files ? { files } : {}); // files: an in-memory index override (mutation tests)
  const found = discoverGuards(dir);
  const loaded = [];
  const results = [];
  if (!found.length) results.push({ guard: "runner", rule: "runner:non-empty", ok: false, detail: `no *.guard.mjs files found in ${dir}` });
  for (const g of found) {
    let mod;
    try { mod = await import(pathToFileURL(g.file).href); } catch (e) {
      results.push({ guard: g.stem, rule: `${g.stem}:load`, ok: false, detail: `guard failed to load: ${e?.message || e}` });
      continue;
    }
    const meta = mod.guardMeta;
    const problems = [];
    if (!meta || typeof meta !== "object") problems.push("missing export guardMeta");
    else {
      if (meta.id !== g.stem) problems.push(`guardMeta.id '${meta?.id}' must equal the file stem '${g.stem}'`);
      if (!meta.mechanism) problems.push("guardMeta.mechanism is empty");
      if (!Array.isArray(meta.rules) || !meta.rules.length) problems.push("guardMeta.rules is empty");
      for (const r of meta.rules || []) if (!String(r).startsWith(`${g.stem}:`)) problems.push(`rule '${r}' must start with '${g.stem}:'`);
    }
    if (typeof mod.run !== "function") problems.push("missing export async function run(ctx)");
    if (problems.length) { results.push({ guard: g.stem, rule: `${g.stem}:contract`, ok: false, detail: problems.join("; ") }); continue; }
    loaded.push({ ...g, meta, run: mod.run });
  }
  if (found.length && !loaded.some((g) => g.stem === "doc_sync")) {
    results.push({ guard: "runner", rule: "runner:doc-sync-present", ok: false, detail: "doc_sync.guard.mjs is missing or failed to load" });
  }
  ctx.guardMetas = loaded.map((g) => ({ stem: g.stem, file: path.relative(root, g.file).replace(/\\/g, "/"), meta: g.meta }));

  const wanted = only.length ? loaded.filter((g) => g.stem === "doc_sync" || only.some((w) => g.stem.includes(w))) : loaded;
  for (const g of wanted) {
    let out;
    try { out = await g.run(ctx); } catch (e) {
      results.push({ guard: g.stem, rule: `${g.stem}:*`, ok: false, detail: `guard crashed: ${e?.stack || e}` });
      continue;
    }
    const list = Array.isArray(out) ? out : [];
    for (const r of list) {
      const known = g.meta.rules.includes(r?.rule);
      results.push({ guard: g.stem, ...r, ok: Boolean(r?.ok) && known, ...(known ? {} : { detail: `unregistered rule id '${r?.rule}' (add it to guardMeta.rules): ${r?.detail || ""}` }) });
    }
    for (const id of g.meta.rules) if (!list.some((r) => r?.rule === id)) results.push({ guard: g.stem, rule: id, ok: false, detail: "registered check produced no result" });
  }
  const ms = performance.now() - t0;
  const failures = results.filter((r) => !r.ok);
  return { ok: failures.length === 0, results, failures, guards: wanted.length, files: ctx.files.size, ms, scanMs: ctx.scanMs };
}

/** Human summary text. */
export function formatReport(rep) {
  const lines = [];
  const byGuard = new Map();
  for (const r of rep.results) { if (!byGuard.has(r.guard)) byGuard.set(r.guard, []); byGuard.get(r.guard).push(r); }
  for (const [guard, list] of byGuard) {
    const bad = list.filter((r) => !r.ok);
    lines.push(`${bad.length ? "FAIL" : "pass"}  ${guard.padEnd(20)} ${list.length - bad.length}/${list.length}`);
    for (const r of bad) {
      lines.push(`      x ${r.rule}`);
      for (const l of String(r.detail || "").split("\n")) lines.push(`        ${l}`);
    }
  }
  const passed = rep.results.length - rep.failures.length;
  lines.push("");
  lines.push(`${rep.ok ? "PASS" : "FAIL"}: ${passed}/${rep.results.length} guard checks passed (${rep.guards} guard files, ${rep.files} files scanned in ${Math.round(rep.scanMs)} ms) in ${Math.round(rep.ms)} ms`);
  if (rep.ms > TIME_BUDGET_MS) lines.push(`WARNING: over the ${TIME_BUDGET_MS} ms budget - keep guards on the shared in-memory index`);
  return lines.join("\n");
}

/**
 * Gate helper for check / build / release scripts: runs this suite in a hidden child process (`windowsHide: true`,
 * never a shell) and returns its exit status (non-zero on any guard failure, a crash or a signal). Callers must stop
 * with that status: `const g = runGuardsGate({ label }); if (g !== 0) process.exit(g);`.
 */
export function runGuardsGate({ label = "gate", stdio = "inherit" } = {}) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { cwd: REPO_ROOT, stdio, windowsHide: true });
  const status = r.error ? 1 : (r.status ?? 1);
  if (status !== 0) console.error(`${label}: BLOCKED - node scripts/run_guards.mjs failed (exit ${status}${r.error ? `, ${r.error.message}` : ""}); fix the design-rule guard failures first`);
  return status;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const only = args.filter((a) => !a.startsWith("--"));
  const rep = await runAllGuards({ only });
  if (json) process.stdout.write(`${JSON.stringify({ ok: rep.ok, ms: Math.round(rep.ms), passed: rep.results.length - rep.failures.length, total: rep.results.length, failures: rep.failures }, null, 2)}\n`);
  else process.stdout.write(`${formatReport(rep)}\n`);
  process.exitCode = rep.ok ? 0 : 1;
}
