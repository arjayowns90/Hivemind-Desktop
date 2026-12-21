// Syntax-check every server / test / script module (.mjs) and every web UI module (web/**/*.js) with `node --check`.
// package.json has "type": "module", so web/*.js files are checked as ES modules.
// Gate first: the design-rule guard suite (scripts/run_guards.mjs) must pass or the check stops with its exit code.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGuardsGate } from "./run_guards.mjs";

const guardStatus = runGuardsGate({ label: "check" });
if (guardStatus !== 0) process.exit(guardStatus);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [];
const walk = (dir, exts) => {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walk(rel, exts);
    else if (exts.some((x) => e.name.endsWith(x))) files.push(rel);
  }
};
for (const dir of ["server", "tests", "scripts"]) walk(dir, [".mjs", ".js"]);
walk("web", [".js", ".mjs"]);

// v2.4.5: `node --check` runs in a bounded concurrency pool; results are printed in sorted path order (same
// `ok   <file>` / `FAIL <file>` lines and summary as before) and every failure is reported, not just the first.
const CHECK_CONCURRENCY = Math.max(2, Math.min(os.availableParallelism?.() || 4, 8));
const checkOne = (rel) => new Promise((resolve) => {
  execFile(process.execPath, ["--check", path.join(root, rel)], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, _out, stderr) => {
    resolve({ rel, ok: !err, stderr: err ? String(stderr || err.message || err) : "" });
  });
});
async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => { while (next < items.length) { const i = next++; results[i] = await worker(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
}
const posix = (rel) => rel.replace(/\\/g, "/");
files.sort((a, b) => (posix(a) < posix(b) ? -1 : posix(a) > posix(b) ? 1 : 0));
const results = await runPool(files, CHECK_CONCURRENCY, checkOne);
let bad = 0;
for (const r of results) {
  if (r.ok) console.log(`ok   ${posix(r.rel)}`);
  else { bad++; console.log(`FAIL ${posix(r.rel)}\n${r.stderr}`); }
}
console.log(`\n${files.length - bad}/${files.length} files OK${bad ? `, ${bad} FAILED` : ""}`);

// v1.2.9: no web UI module may read a top-level const / let / class before it is initialized while it is still being
// evaluated (v1.2.8's blank-window crash: "Cannot access 'IN_SHELL' before initialization"). See scripts/tdz_audit.mjs.
const { auditFiles, webModules } = await import("./tdz_audit.mjs");
const tdz = auditFiles(webModules(root));
let tdzBad = 0;
for (const r of tdz) {
  const rel = path.relative(root, r.file).replace(/\\/g, "/");
  if (r.error) { tdzBad++; console.log(`FAIL tdz ${rel}: ${r.error}`); }
  for (const f of r.findings) { tdzBad++; console.log(`FAIL tdz ${rel}:${f.useLine} reads '${f.name}' (declared at line ${f.declLine}) via ${f.via}`); }
}
console.log(`${tdz.length - tdz.filter((r) => r.error || r.findings.length).length}/${tdz.length} web modules TDZ-clean${tdzBad ? `, ${tdzBad} FINDING(S)` : ""}`);
process.exit(bad || tdzBad ? 1 : 0);
