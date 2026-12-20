// Syntax-check every server / test / script module (.mjs) and every web UI module (web/**/*.js) with `node --check`.
// package.json has "type": "module", so web/*.js files are checked as ES modules.
// Gate first: the design-rule guard suite (scripts/run_guards.mjs) must pass or the check stops with its exit code.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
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

let bad = 0;
for (const rel of files) {
  try { execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe", windowsHide: true }); console.log(`ok   ${rel.replace(/\\/g, "/")}`); }
  catch (e) { bad++; console.log(`FAIL ${rel.replace(/\\/g, "/")}\n${e.stderr}`); }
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
